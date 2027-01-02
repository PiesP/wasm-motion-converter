// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { getErrorMessage } from '@piesp/browser-core/error';
import { isRecord } from '@piesp/browser-core/util';
import type { VideoRotation } from '@t/conversion-types';

import { globalBufferPool } from './buffer-pool';
import type { FrameMemoryReservation } from './frame-memory';
import {
  loadCompiledOwnedVp8Module,
  type OwnedVp8Settings,
  type OwnedVp8Stats,
} from './owned-vp8-core';
import type { OwnedVp8MemoryBroker } from './owned-vp8-memory';
import type { PresentationInterval } from './presentation-timing';
import { createEncoderWorker } from './worker-pool';

const MAX_PARALLEL_VP8_WORKERS = 4;
const MIN_PARALLEL_VP8_FRAMES = 4;
const ESTIMATED_VP8_BASE_LINEAR_BYTES = 2 * 1024 * 1024;
const ESTIMATED_VP8_PER_PIXEL_BYTES = 48;

export interface OwnedVp8OrderedResult {
  bitstream: Uint8Array;
  timing: PresentationInterval;
  stats: OwnedVp8Stats;
}

interface InFlightVp8Task {
  frameIndex: number;
  workerIndex: number;
  target: FrameMemoryReservation;
  timing: PresentationInterval;
  resolve: (result: OwnedVp8OrderedResult) => void;
  reject: (error: Error) => void;
}

interface WorkerSlot {
  index: number;
  worker: Worker;
  busy: boolean;
}

export function estimateOwnedVp8WorkerCount(
  width: number,
  height: number,
  totalFrames: number,
  hardwareConcurrency?: number
): number {
  if (typeof Worker === 'undefined' || totalFrames < MIN_PARALLEL_VP8_FRAMES) return 1;
  const cores =
    hardwareConcurrency ?? (typeof navigator !== 'undefined' ? navigator.hardwareConcurrency : 4);
  const byCores = Math.min(MAX_PARALLEL_VP8_WORKERS, Math.max(1, (cores || 4) - 1));
  const pixels = width * height;
  const byResolution =
    pixels > 1920 * 1080 ? 2 : pixels > 1280 * 720 ? 3 : MAX_PARALLEL_VP8_WORKERS;
  return Math.max(1, Math.min(byCores, byResolution, totalFrames));
}

export class OwnedVp8WorkerPool {
  private readonly slots: WorkerSlot[];
  private readonly tasks = new Map<number, InFlightVp8Task>();
  private readonly completed = new Map<number, OwnedVp8OrderedResult>();
  private nextTaskId = 1;
  private nextDeliverIndex = 0;
  private nextSubmitIndex = 0;
  private failure: Error | null = null;
  private retired = false;
  private capacityWaiters: Array<() => void> = [];

  private constructor(
    slots: WorkerSlot[],
    private readonly broker: OwnedVp8MemoryBroker,
    private readonly onOrderedFrame: (result: OwnedVp8OrderedResult) => void,
    private readonly signal?: AbortSignal
  ) {
    this.slots = slots;
    for (const slot of this.slots) {
      slot.worker.onmessage = (event: MessageEvent) => this.handleMessage(slot, event);
      slot.worker.onerror = (event: ErrorEvent) => {
        const err = new Error(event.message || 'Owned VP8 worker crashed');
        this.recordFailure(err);
      };
    }
  }

  static async create(options: {
    width: number;
    height: number;
    workerCount: number;
    broker: OwnedVp8MemoryBroker;
    onOrderedFrame: (result: OwnedVp8OrderedResult) => void;
    signal?: AbortSignal;
    workerFactory?: () => Worker;
  }): Promise<OwnedVp8WorkerPool | null> {
    const count = Math.min(MAX_PARALLEL_VP8_WORKERS, Math.max(1, options.workerCount));
    if (count < 2 || (typeof Worker === 'undefined' && !options.workerFactory)) {
      return null;
    }

    const estimatedPerWorker =
      ESTIMATED_VP8_BASE_LINEAR_BYTES +
      options.width * options.height * ESTIMATED_VP8_PER_PIXEL_BYTES;
    try {
      for (let i = 0; i < count; i++) {
        options.broker.reserveWorker(i, estimatedPerWorker, 0);
      }
    } catch {
      for (let i = 0; i < count; i++) options.broker.releaseWorker(i);
      return null;
    }

    const factory = options.workerFactory ?? createEncoderWorker;
    const slots: WorkerSlot[] = [];
    const terminateSlots = (): void => {
      for (const slot of slots) {
        try {
          slot.worker.terminate();
        } catch {
          // Ignore teardown errors.
        }
        options.broker.releaseWorker(slot.index);
      }
    };
    // Spawn worker threads concurrently with WASM module loading so ES module
    // parse/boot overlaps network fetch and compilation.
    for (let i = 0; i < count; i++) {
      try {
        slots.push({ index: i, worker: factory(), busy: false });
      } catch {
        terminateSlots();
        return null;
      }
    }

    let compiled;
    try {
      compiled = await loadCompiledOwnedVp8Module({
        accounting: options.broker,
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (err) {
      terminateSlots();
      for (let i = slots.length; i < count; i++) options.broker.releaseWorker(i);
      throw err;
    }

    try {
      await Promise.all(
        slots.map(
          (slot) =>
            new Promise<void>((resolve, reject) => {
              const initId = slot.index + 1;
              const onInitMessage = (event: MessageEvent) => {
                if (!isRecord(event.data) || event.data.id !== initId) return;
                if (event.data.type === 'vp8-init-ok') {
                  const linear =
                    typeof event.data.linearCapacityBytes === 'number'
                      ? event.data.linearCapacityBytes
                      : 0;
                  options.broker.reserveWorker(slot.index, Math.max(linear, estimatedPerWorker), 0);
                  resolve();
                } else if (event.data.type === 'vp8-error') {
                  reject(
                    new Error(
                      typeof event.data.error === 'string' ? event.data.error : 'VP8 init failed'
                    )
                  );
                }
              };
              slot.worker.onmessage = onInitMessage;
              slot.worker.onerror = (event: ErrorEvent) => {
                reject(new Error(event.message || 'VP8 worker init error'));
              };
              slot.worker.postMessage({
                type: 'vp8-init',
                id: initId,
                module: compiled.module,
                initialPages: compiled.initialPages,
              });
            })
        )
      );
    } catch {
      terminateSlots();
      return null;
    }

    return new OwnedVp8WorkerPool(slots, options.broker, options.onOrderedFrame, options.signal);
  }

  get size(): number {
    return this.slots.length;
  }

  private wakeWaiters(): void {
    const waiters = this.capacityWaiters;
    this.capacityWaiters = [];
    for (const wake of waiters) wake();
  }

  private recordFailure(err: Error): void {
    this.failure ??= err;
    for (const [id, task] of this.tasks) {
      this.tasks.delete(id);
      task.target.release();
      task.reject(this.failure);
    }
    this.wakeWaiters();
  }

  private drainOrdered(): void {
    while (this.completed.has(this.nextDeliverIndex)) {
      const result = this.completed.get(this.nextDeliverIndex)!;
      this.completed.delete(this.nextDeliverIndex);
      this.nextDeliverIndex++;
      try {
        this.onOrderedFrame(result);
      } catch (err) {
        const error = err instanceof Error ? err : new Error(getErrorMessage(err));
        this.recordFailure(error);
        return;
      }
    }
  }

  private handleMessage(slot: WorkerSlot, event: MessageEvent): void {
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
    task.target.release();

    if (
      data.type === 'vp8-encoded' &&
      data.bitstream instanceof Uint8Array &&
      isRecord(data.stats)
    ) {
      const stats = data.stats as unknown as OwnedVp8Stats;
      if (typeof stats.actualLinearCapacityBytes === 'number') {
        try {
          this.broker.observeWorker(slot.index, stats.actualLinearCapacityBytes);
        } catch (err) {
          const error = err instanceof Error ? err : new Error(getErrorMessage(err));
          this.recordFailure(error);
          task.reject(error);
          return;
        }
      }
      const result: OwnedVp8OrderedResult = {
        bitstream: data.bitstream,
        timing: task.timing,
        stats,
      };
      this.completed.set(task.frameIndex, result);
      this.drainOrdered();
      task.resolve(result);
      this.wakeWaiters();
      return;
    }

    const message = typeof data.error === 'string' ? data.error : 'VP8 worker encode failed';
    const error = new Error(message);
    this.recordFailure(error);
    task.reject(error);
  }

  private async acquireIdleSlot(): Promise<WorkerSlot> {
    for (;;) {
      if (this.failure) throw this.failure;
      if (this.signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
      if (this.retired) throw new Error('Owned VP8 worker pool is retired');
      const idle = this.slots.find((slot) => !slot.busy);
      if (idle) return idle;
      await new Promise<void>((resolve) => this.capacityWaiters.push(resolve));
    }
  }

  async submitFrame(
    rgbData: Uint8Array,
    target: FrameMemoryReservation,
    timing: PresentationInterval,
    settings: OwnedVp8Settings
  ): Promise<void> {
    if (this.failure) {
      globalBufferPool.release(rgbData);
      target.release();
      throw this.failure;
    }
    let slot: WorkerSlot;
    try {
      slot = await this.acquireIdleSlot();
    } catch (err) {
      globalBufferPool.release(rgbData);
      target.release();
      throw err;
    }
    const id = this.nextTaskId++;
    const frameIndex = this.nextSubmitIndex++;
    slot.busy = true;
    const taskPromise = new Promise<OwnedVp8OrderedResult>((resolve, reject) => {
      this.tasks.set(id, { frameIndex, workerIndex: slot.index, target, timing, resolve, reject });
    });
    void taskPromise.catch(() => undefined);

    const payloadPixels = rgbData.buffer instanceof ArrayBuffer ? rgbData : rgbData.slice();
    const transferBuffer = payloadPixels.buffer as ArrayBuffer;
    try {
      slot.worker.postMessage(
        {
          type: 'vp8-encode',
          id,
          pixels: payloadPixels,
          width: settings.width,
          height: settings.height,
          stride: settings.stride,
          layout: settings.layout,
          quality: settings.quality,
          outputLimit: settings.outputLimit,
          externalLiveBytes: Math.max(settings.externalLiveBytes, payloadPixels.buffer.byteLength),
          retainedOutputBytes: settings.retainedOutputBytes,
        },
        [transferBuffer]
      );
      globalBufferPool.releaseTransferred(transferBuffer);
    } catch (err) {
      this.tasks.delete(id);
      slot.busy = false;
      target.release();
      const error = err instanceof Error ? err : new Error(getErrorMessage(err));
      this.recordFailure(error);
      throw error;
    }
  }

  async submitVideoFrame(
    frame: VideoFrame,
    target: FrameMemoryReservation,
    timing: PresentationInterval,
    settings: OwnedVp8Settings,
    rotation: VideoRotation = 0
  ): Promise<void> {
    if (this.failure) {
      frame.close();
      target.release();
      throw this.failure;
    }
    let slot: WorkerSlot;
    try {
      slot = await this.acquireIdleSlot();
    } catch (err) {
      frame.close();
      target.release();
      throw err;
    }
    const id = this.nextTaskId++;
    const frameIndex = this.nextSubmitIndex++;
    slot.busy = true;
    const taskPromise = new Promise<OwnedVp8OrderedResult>((resolve, reject) => {
      this.tasks.set(id, { frameIndex, workerIndex: slot.index, target, timing, resolve, reject });
    });
    void taskPromise.catch(() => undefined);

    try {
      slot.worker.postMessage(
        {
          type: 'vp8-encode-frame',
          id,
          frame,
          width: settings.width,
          height: settings.height,
          quality: settings.quality,
          rotation,
          outputLimit: settings.outputLimit,
          externalLiveBytes: settings.externalLiveBytes,
          retainedOutputBytes: settings.retainedOutputBytes,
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
      target.release();
      const error = err instanceof Error ? err : new Error(getErrorMessage(err));
      this.recordFailure(error);
      throw error;
    }
  }

  async flush(): Promise<void> {
    while (this.tasks.size > 0) {
      if (this.failure) throw this.failure;
      await new Promise<void>((resolve) => this.capacityWaiters.push(resolve));
    }
    if (this.failure) throw this.failure;
    this.drainOrdered();
  }

  retire(): void {
    if (this.retired) return;
    this.retired = true;
    for (const [id, task] of this.tasks) {
      this.tasks.delete(id);
      task.target.release();
      task.reject(new DOMException('Cancelled', 'AbortError'));
    }
    for (const slot of this.slots) {
      try {
        slot.worker.postMessage({ type: 'vp8-retire' });
      } catch {
        // Worker may already be closed.
      }
      try {
        slot.worker.terminate();
      } catch {
        // Ignore termination failures.
      }
      this.broker.releaseWorker(slot.index);
    }
    this.completed.clear();
    this.wakeWaiters();
  }
}
