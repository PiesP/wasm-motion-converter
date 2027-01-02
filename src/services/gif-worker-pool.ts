// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { getErrorMessage } from '@piesp/browser-core/error';
import { isRecord } from '@piesp/browser-core/util';
import type { VideoRotation } from '@t/conversion-types';

import { globalBufferPool } from './buffer-pool';
import { compileGifScalarModule } from './gif-scalar-wasm';
import type { PresentationInterval } from './presentation-timing';
import { createEncoderWorker } from './worker-pool';

const MAX_PARALLEL_GIF_WORKERS = 4;
const MIN_PARALLEL_GIF_FRAMES = 4;
const ESTIMATED_GIF_WORKER_WASM_BYTES = 4 * 1024 * 1024;

export interface GifEncodedWorkerResult {
  indexed: Uint8Array;
  palette: number[][];
  colorHash: number;
  compressed: Uint8Array;
  depth: number;
  useGlobalPalette: boolean;
  wasmCapacity: number;
  presentation: PresentationInterval;
  frameNum: number;
}

interface InFlightGifTask {
  seq: number;
  frameNum: number;
  presentation: PresentationInterval;
  resolve: (result: GifEncodedWorkerResult) => void;
  reject: (error: Error) => void;
}

interface GifWorkerSlot {
  index: number;
  worker: Worker;
  busy: boolean;
}

export class GifWorkerPool {
  private readonly slots: GifWorkerSlot[];
  private readonly tasks = new Map<number, InFlightGifTask>();
  private readonly completed = new Map<number, GifEncodedWorkerResult>();
  private nextTaskId = 1;
  private nextSubmitSeq = 0;
  private nextDeliverSeq = 0;
  private globalPalette: number[][] | null = null;
  private peakWasmCapacityBytes = 0;
  private failure: Error | null = null;
  private retired = false;
  private capacityWaiters: Array<() => void> = [];

  private constructor(
    slots: GifWorkerSlot[],
    private readonly onOrderedResult: (result: GifEncodedWorkerResult) => Promise<void> | void,
    private readonly signal?: AbortSignal
  ) {
    this.slots = slots;
    for (const slot of this.slots) {
      slot.worker.onmessage = (event: MessageEvent) => this.handleMessage(slot, event);
      slot.worker.onerror = (event: ErrorEvent) => {
        this.recordFailure(new Error(event.message || 'GIF worker crashed'));
      };
    }
  }

  static async create(options: {
    width: number;
    height: number;
    estimatedFrames: number;
    assertMemory: (additionalBytes: number) => void;
    precompiledModule?: Promise<WebAssembly.Module> | undefined;
    onOrderedResult: (result: GifEncodedWorkerResult) => Promise<void> | void;
    signal?: AbortSignal | undefined;
    workerFactory?: () => Worker;
    hardwareConcurrency?: number | undefined;
  }): Promise<GifWorkerPool | null> {
    if (
      options.estimatedFrames < MIN_PARALLEL_GIF_FRAMES ||
      (typeof Worker === 'undefined' && !options.workerFactory)
    ) {
      return null;
    }
    const cores =
      options.hardwareConcurrency ??
      (typeof navigator !== 'undefined' ? navigator.hardwareConcurrency : 4);
    const maxWorkers = Math.min(
      MAX_PARALLEL_GIF_WORKERS,
      Math.max(1, (cores || 4) - 1),
      options.estimatedFrames
    );
    if (maxWorkers < 2) return null;

    const pixelCount = options.width * options.height;
    const perWorkerWorking =
      Math.max(ESTIMATED_GIF_WORKER_WASM_BYTES, pixelCount * 6) + pixelCount * 5;
    let workerCount = 0;
    for (let candidate = maxWorkers; candidate >= 2; candidate--) {
      try {
        options.assertMemory(candidate * perWorkerWorking);
        workerCount = candidate;
        break;
      } catch {
        // Try fewer workers.
      }
    }
    if (workerCount < 2) return null;

    const factory = options.workerFactory ?? createEncoderWorker;
    const slots: GifWorkerSlot[] = [];
    const terminateSlots = (): void => {
      for (const slot of slots) {
        try {
          slot.worker.terminate();
        } catch {
          // Ignore teardown errors.
        }
      }
    };
    const modulePromise = options.precompiledModule ?? compileGifScalarModule(options.signal);
    void modulePromise.catch(() => undefined);
    // Spawn worker threads concurrently with WASM compilation.
    for (let i = 0; i < workerCount; i++) {
      try {
        slots.push({ index: i, worker: factory(), busy: false });
      } catch {
        terminateSlots();
        return null;
      }
    }

    let module: WebAssembly.Module;
    try {
      module = await modulePromise;
    } catch (err) {
      terminateSlots();
      if (options.signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
        throw err;
      }
      return null;
    }
    if (options.signal?.aborted) {
      terminateSlots();
      return null;
    }

    try {
      await Promise.all(
        slots.map(
          (slot) =>
            new Promise<void>((resolve, reject) => {
              const initId = slot.index + 1;
              slot.worker.onmessage = (event: MessageEvent) => {
                if (!isRecord(event.data) || event.data.id !== initId) return;
                if (event.data.type === 'gif-init-ok') {
                  resolve();
                } else if (event.data.type === 'gif-error') {
                  reject(
                    new Error(
                      typeof event.data.error === 'string' ? event.data.error : 'GIF init failed'
                    )
                  );
                }
              };
              slot.worker.onerror = (event: ErrorEvent) => {
                reject(new Error(event.message || 'GIF worker init error'));
              };
              slot.worker.postMessage({ type: 'gif-init', id: initId, module });
            })
        )
      );
    } catch {
      terminateSlots();
      return null;
    }

    return new GifWorkerPool(slots, options.onOrderedResult, options.signal);
  }

  get size(): number {
    return this.slots.length;
  }

  get wasmCapacity(): number {
    return this.peakWasmCapacityBytes;
  }

  get currentGlobalPalette(): number[][] | null {
    return this.globalPalette;
  }

  private deliverChain: Promise<void> = Promise.resolve();

  private wakeWaiters(): void {
    const waiters = this.capacityWaiters;
    this.capacityWaiters = [];
    for (const wake of waiters) wake();
  }

  private recordFailure(err: Error): void {
    this.failure ??= err;
    for (const [id, task] of this.tasks) {
      this.tasks.delete(id);
      task.reject(this.failure);
    }
    this.wakeWaiters();
  }

  private scheduleOrderedDrain(): void {
    this.deliverChain = this.deliverChain.then(async () => {
      while (!this.failure && this.completed.has(this.nextDeliverSeq)) {
        const result = this.completed.get(this.nextDeliverSeq)!;
        this.completed.delete(this.nextDeliverSeq);
        this.nextDeliverSeq++;
        try {
          await this.onOrderedResult(result);
        } catch (err) {
          this.recordFailure(err instanceof Error ? err : new Error(getErrorMessage(err)));
          return;
        }
      }
    });
  }

  private handleMessage(slot: GifWorkerSlot, event: MessageEvent): void {
    const data = event.data;
    if (!isRecord(data) || typeof data.id !== 'number') return;
    const task = this.tasks.get(data.id);
    if (!task) {
      if (data.recycledBuffer instanceof ArrayBuffer) {
        globalBufferPool.release(new Uint8Array(data.recycledBuffer));
      }
      return;
    }
    this.tasks.delete(data.id);
    slot.busy = false;
    if (data.recycledBuffer instanceof ArrayBuffer) {
      globalBufferPool.release(new Uint8Array(data.recycledBuffer));
    }

    if (
      data.type === 'gif-encoded' &&
      data.indexed instanceof Uint8Array &&
      data.compressed instanceof Uint8Array &&
      Array.isArray(data.palette) &&
      typeof data.colorHash === 'number' &&
      typeof data.depth === 'number' &&
      typeof data.useGlobalPalette === 'boolean' &&
      typeof data.wasmCapacity === 'number'
    ) {
      this.peakWasmCapacityBytes = Math.max(this.peakWasmCapacityBytes, data.wasmCapacity);
      const result: GifEncodedWorkerResult = {
        indexed: data.indexed,
        palette: data.palette as number[][],
        colorHash: data.colorHash,
        compressed: data.compressed,
        depth: data.depth,
        useGlobalPalette: data.useGlobalPalette,
        wasmCapacity: data.wasmCapacity,
        presentation: task.presentation,
        frameNum: task.frameNum,
      };
      this.completed.set(task.seq, result);
      this.scheduleOrderedDrain();
      task.resolve(result);
      this.wakeWaiters();
      return;
    }

    const message = typeof data.error === 'string' ? data.error : 'GIF worker encode failed';
    const error = new Error(message);
    this.recordFailure(error);
    task.reject(error);
  }

  private broadcastGlobalPalette(palette: number[][]): void {
    this.globalPalette = palette;
    for (const slot of this.slots) {
      slot.worker.postMessage({ type: 'gif-global', palette });
    }
  }

  private async acquireIdleSlot(): Promise<GifWorkerSlot> {
    for (;;) {
      if (this.failure) throw this.failure;
      if (this.signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
      if (this.retired) throw new Error('GIF worker pool is retired');
      const idle = this.slots.find((slot) => !slot.busy);
      if (idle) return idle;
      await new Promise<void>((resolve) => this.capacityWaiters.push(resolve));
    }
  }

  async submitFrame(
    rgbaData: Uint8Array,
    width: number,
    height: number,
    maxColors: number,
    ditherStrength: number,
    frameNum: number,
    presentation: PresentationInterval
  ): Promise<void> {
    if (this.failure) {
      globalBufferPool.release(rgbaData);
      throw this.failure;
    }
    let slot: GifWorkerSlot;
    try {
      slot = await this.acquireIdleSlot();
    } catch (err) {
      globalBufferPool.release(rgbaData);
      throw err;
    }
    const id = this.nextTaskId++;
    const seq = this.nextSubmitSeq++;
    slot.busy = true;
    const taskPromise = new Promise<GifEncodedWorkerResult>((resolve, reject) => {
      this.tasks.set(id, { seq, frameNum, presentation, resolve, reject });
    });
    if (seq > 0) void taskPromise.catch(() => undefined);

    const payloadPixels = rgbaData.buffer instanceof ArrayBuffer ? rgbaData : rgbaData.slice();
    const transferBuffer = payloadPixels.buffer as ArrayBuffer;
    try {
      slot.worker.postMessage(
        {
          type: 'gif-encode',
          id,
          rgbaData: payloadPixels,
          width,
          height,
          maxColors,
          ditherStrength,
        },
        [transferBuffer]
      );
      globalBufferPool.releaseTransferred(transferBuffer);
    } catch (err) {
      this.tasks.delete(id);
      slot.busy = false;
      const error = err instanceof Error ? err : new Error(getErrorMessage(err));
      this.recordFailure(error);
      throw error;
    }

    // Wait for Frame 0 so its palette establishes the shared global table
    // before dispatching subsequent frames in parallel (byte-exact parity).
    if (seq === 0) {
      const first = await taskPromise;
      this.broadcastGlobalPalette(first.palette);
      await this.deliverChain;
      if (this.failure) throw this.failure;
    }
  }

  async submitVideoFrame(
    frame: VideoFrame,
    width: number,
    height: number,
    maxColors: number,
    ditherStrength: number,
    frameNum: number,
    presentation: PresentationInterval,
    rotation: VideoRotation = 0
  ): Promise<void> {
    if (this.failure) {
      frame.close();
      throw this.failure;
    }
    let slot: GifWorkerSlot;
    try {
      slot = await this.acquireIdleSlot();
    } catch (err) {
      frame.close();
      throw err;
    }
    const id = this.nextTaskId++;
    const seq = this.nextSubmitSeq++;
    slot.busy = true;
    const taskPromise = new Promise<GifEncodedWorkerResult>((resolve, reject) => {
      this.tasks.set(id, { seq, frameNum, presentation, resolve, reject });
    });
    if (seq > 0) void taskPromise.catch(() => undefined);

    try {
      slot.worker.postMessage(
        {
          type: 'gif-encode-frame',
          id,
          frame,
          width,
          height,
          maxColors,
          ditherStrength,
          rotation,
        },
        [frame]
      );
    } catch (err) {
      try {
        frame.close();
      } catch {
        // Already closed or detached.
      }
      this.tasks.delete(id);
      slot.busy = false;
      const error = err instanceof Error ? err : new Error(getErrorMessage(err));
      this.recordFailure(error);
      throw error;
    }

    if (seq === 0) {
      const first = await taskPromise;
      this.broadcastGlobalPalette(first.palette);
    }
  }

  async flush(): Promise<void> {
    while (this.tasks.size > 0) {
      if (this.failure) throw this.failure;
      await new Promise<void>((resolve) => this.capacityWaiters.push(resolve));
    }
    await this.deliverChain;
    if (this.failure) throw this.failure;
  }

  retire(): void {
    if (this.retired) return;
    this.retired = true;
    for (const [id, task] of this.tasks) {
      this.tasks.delete(id);
      task.reject(new DOMException('Cancelled', 'AbortError'));
    }
    for (const slot of this.slots) {
      try {
        slot.worker.postMessage({ type: 'gif-retire' });
      } catch {
        // Ignore teardown errors.
      }
      try {
        slot.worker.terminate();
      } catch {
        // Ignore termination failures.
      }
    }
    this.completed.clear();
    this.wakeWaiters();
  }
}
