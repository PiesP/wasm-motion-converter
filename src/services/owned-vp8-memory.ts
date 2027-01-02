// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import {
  DEMUX_MEMORY_BUDGET_BYTES,
  FRAME_PIPELINE_MEMORY_BUDGET_BYTES,
  WEBP_MAX_OUTPUT_BYTES,
  WORKER_MAX_MEMORY_MB,
  BYTES_PER_MB,
} from '@utils/constants';

import { globalBufferPool } from './buffer-pool';
import type { DemuxResult } from './demuxer-service';
import type { FrameMemoryUsage, WebpFrameMemoryBudget } from './frame-memory';
import {
  OwnedVp8MemoryAdmissionError,
  OwnedVp8OutputLimitError,
  type OwnedVp8Accounting,
} from './owned-vp8-core';
import { getOwnedVp8ModuleBytes } from './owned-vp8-module-state';
import type { StreamingWebpMuxer } from './streaming-webp-encoder';

const MAX_CONVERSION_BYTES = WORKER_MAX_MEMORY_MB * BYTES_PER_MB;

/** Synchronous conversion-wide admission. The 128 MiB demux reserve already
 * includes both index copies; the original input ArrayBuffer is outside it. */
export class OwnedVp8MemoryBroker implements OwnedVp8Accounting {
  private readonly workerLinear = new Map<number, number>();
  private readonly workerHostCopy = new Map<number, number>();
  private released = false;
  private readonly removeFrameGuard: () => void;
  private readonly removePoolGuard: () => void;

  private get totalLinearCapacityBytes(): number {
    let total = 0;
    for (const bytes of this.workerLinear.values()) total += bytes;
    return total;
  }

  private get totalHostCopyBytes(): number {
    let total = 0;
    for (const bytes of this.workerHostCopy.values()) total += bytes;
    return total;
  }

  constructor(
    private readonly demux: DemuxResult,
    private readonly frames: WebpFrameMemoryBudget,
    private readonly muxer: StreamingWebpMuxer,
    private readonly assertAdditionalMemoryBytes: (bytes: number) => void,
    private readonly maxOutputBytes = WEBP_MAX_OUTPUT_BYTES
  ) {
    this.removeFrameGuard = frames.installAdmissionGuard((nextUsage) => {
      this.assertTotal(
        this.muxer.retainedBytes,
        this.totalLinearCapacityBytes,
        this.totalHostCopyBytes,
        getOwnedVp8ModuleBytes(),
        nextUsage
      );
    });
    try {
      this.removePoolGuard = globalBufferPool.installGrowthGuard((nextPooledBytes) => {
        this.assertTotal(
          this.muxer.retainedBytes,
          this.totalLinearCapacityBytes,
          this.totalHostCopyBytes,
          getOwnedVp8ModuleBytes(),
          this.frames.usage,
          nextPooledBytes
        );
      });
    } catch (error) {
      this.removeFrameGuard();
      throw error;
    }
  }

  /** Target reservations cover both output pixels and transient copy scratch.
   * Credit pooled active/idle storage once against that shared reservation; an
   * idle RGBA scratch buffer is still part of the reserved RGB copy footprint. */
  get frameLiveBytes(): number {
    return this.frameLiveFor(this.frames.usage, globalBufferPool.totalRetainedMemory);
  }

  private frameLiveFor(usage: FrameMemoryUsage, pooledBytes: number): number {
    const poolExcess = Math.max(0, pooledBytes - usage.targetBytes);
    return usage.totalBytes + poolExcess;
  }

  private assertTotal(
    muxBytes: number,
    linearBytes: number,
    copyBytes: number,
    moduleBytes = getOwnedVp8ModuleBytes(),
    frameUsage = this.frames.usage,
    pooledBytes = globalBufferPool.totalRetainedMemory
  ): void {
    const frameLiveBytes = this.frameLiveFor(frameUsage, pooledBytes);
    if (
      !Number.isSafeInteger(muxBytes) ||
      !Number.isSafeInteger(linearBytes) ||
      !Number.isSafeInteger(copyBytes) ||
      !Number.isSafeInteger(moduleBytes) ||
      !Number.isSafeInteger(frameLiveBytes) ||
      !Number.isSafeInteger(pooledBytes) ||
      muxBytes < 0 ||
      linearBytes < 0 ||
      copyBytes < 0 ||
      moduleBytes < 0 ||
      pooledBytes < 0 ||
      frameLiveBytes > FRAME_PIPELINE_MEMORY_BUDGET_BYTES ||
      copyBytes > WEBP_MAX_OUTPUT_BYTES
    )
      throw new OwnedVp8MemoryAdmissionError('Owned VP8 host memory reservation is invalid');
    // Includes overlapping pending and emitted bytes before a presentation is settled.
    if (muxBytes > this.maxOutputBytes)
      throw new OwnedVp8MemoryAdmissionError(
        `Owned VP8 live mux memory exceeds ${this.maxOutputBytes} bytes (${muxBytes} bytes required)`
      );
    const total =
      DEMUX_MEMORY_BUDGET_BYTES +
      (this.demux.inputBufferBytes ?? 0) +
      frameLiveBytes +
      muxBytes +
      linearBytes +
      copyBytes +
      moduleBytes;
    if (!Number.isSafeInteger(total) || total > MAX_CONVERSION_BYTES)
      throw new OwnedVp8MemoryAdmissionError('Owned VP8 conversion exceeds aggregate memory');
    // The caller's existing guard already charges original input, both index
    // copies, pooled bytes, and the realm module charge. For a load admission
    // include the proposed increase over the current module charge.
    const alreadyCharged =
      (this.demux.inputBufferBytes ?? 0) +
      2 * (this.demux.indexSnapshotBytes ?? 0) +
      globalBufferPool.totalRetainedMemory +
      getOwnedVp8ModuleBytes();
    this.assertAdditionalMemoryBytes(Math.max(0, total - alreadyCharged));
  }

  assertModuleLoad(bytes: number): void {
    if (this.released) throw new OwnedVp8MemoryAdmissionError('Owned VP8 broker retired');
    this.assertTotal(
      this.muxer.retainedBytes,
      this.totalLinearCapacityBytes,
      this.totalHostCopyBytes,
      bytes
    );
  }

  reserveWorker(workerId: number, linearCapacityBytes: number, hostOutputCopyBytes: number): void {
    if (this.released) throw new OwnedVp8MemoryAdmissionError('Owned VP8 broker retired');
    const nextLinear =
      this.totalLinearCapacityBytes - (this.workerLinear.get(workerId) ?? 0) + linearCapacityBytes;
    const nextHostCopy =
      this.totalHostCopyBytes - (this.workerHostCopy.get(workerId) ?? 0) + hostOutputCopyBytes;
    this.assertTotal(this.muxer.retainedBytes, nextLinear, nextHostCopy);
    this.workerLinear.set(workerId, linearCapacityBytes);
    this.workerHostCopy.set(workerId, hostOutputCopyBytes);
  }

  observeWorker(workerId: number, actualCapacityBytes: number): void {
    if (this.released) return;
    if (actualCapacityBytes > (this.workerLinear.get(workerId) ?? 0))
      throw new OwnedVp8MemoryAdmissionError('Owned VP8 grew beyond reserved linear memory');
    this.assertTotal(
      this.muxer.retainedBytes,
      this.totalLinearCapacityBytes,
      this.totalHostCopyBytes
    );
  }

  releaseWorker(workerId: number): void {
    this.workerLinear.delete(workerId);
    this.workerHostCopy.delete(workerId);
  }

  reserve(linearCapacityBytes: number, hostOutputCopyBytes: number): void {
    this.reserveWorker(0, linearCapacityBytes, hostOutputCopyBytes);
  }

  observe(actualCapacityBytes: number): void {
    this.observeWorker(0, actualCapacityBytes);
  }

  /** The old pending frame may coexist with emitted chunks and the new copy. */
  assertPresentationCopy(startUs: number): void {
    this.assertTotal(
      this.muxer.retainedBeforePresentationCopy(startUs),
      this.totalLinearCapacityBytes,
      this.totalHostCopyBytes
    );
  }

  presentationCopySettled(): void {
    // The mux now owns any new copy and reports it in retainedBytes.
    this.workerHostCopy.set(0, 0);
  }

  assertFinishPresentation(endUs: number): void {
    this.assertTotal(this.muxer.retainedBeforeFinishPresentation(endUs), 0, 0);
  }

  /** Blob and final ArrayBuffer are two complete owned output copies. */
  assertFinalization(emitBlob = false): void {
    const bytes = this.muxer.retainedBytes;
    if (bytes > this.maxOutputBytes)
      throw new OwnedVp8OutputLimitError('Owned VP8 final output copies exceed the byte limit');
    if (emitBlob) {
      this.assertTotal(bytes, 0, 0);
      this.workerHostCopy.set(0, 0);
      return;
    }
    // The output copy is distinct from the retained Blob source.
    this.assertTotal(bytes, 0, bytes);
    this.workerHostCopy.set(0, bytes);
  }

  release(): void {
    if (this.released) return;
    this.released = true;
    this.workerLinear.clear();
    this.workerHostCopy.clear();
  }

  /** Keep conversion-wide guards until finalization and any late copy settle. */
  dispose(): void {
    this.release();
    this.removePoolGuard();
    this.removeFrameGuard();
  }
}
