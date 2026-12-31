// SPDX-License-Identifier: MIT
// Copyright (c) 2025-2026 PiesP

/**
 * Parallel WebP Encoder — encoding only (no decoding).
 *
 * Receives pre-decoded opaque RGBA frames and distributes them to a pool of
 * Web Workers for parallel OffscreenCanvas WebP encoding. Results are
 * collected in order and muxed into an animated WebP container.
 *
 * The current caller decodes outside this encoding pool and is responsible for
 * feeding RGBA frames via submit().
 *
 * The pipeline selects a main-thread fallback before calling this function when
 * the Worker pool is unavailable.
 *
 * Backpressure bounds frames that have been accepted but not yet muxed by both
 * a queue limit and the shared live-frame byte budget.
 */

import type { ProgressCallback, VideoRotation } from '@t/conversion-types';
import { getCanvasWebpQuality } from '@utils/constants';
import { logger } from '@utils/logger';

import { globalBufferPool } from './buffer-pool';
import type { ProfileOperationRecorder } from './conversion-profiler';
import type { BaseEncoderOptions } from './encoder-common';
import {
  type FrameMemoryHandoff,
  type FrameMemoryReservation,
  WebpFrameMemoryBudget,
} from './frame-memory';
import type { OutputLimitOverrides } from './output-limits';
import type { PresentationInterval } from './presentation-timing';
import { StreamingWebpMuxer } from './streaming-webp-encoder';
import { WebpFrameMemoryLimitError } from './webp-parallel-memory-limit-error';
import type { EncodeTaskResult, PoolEncodeTask, WebpWorkerPool } from './worker-pool';

interface FrameEncodeResult {
  bitstream: Uint8Array;
  iccProfile?: Uint8Array | null | undefined;
  timing: PresentationInterval;
}

export interface StreamingWebpEncoder {
  submit: (
    rgbaData: Uint8Array,
    timing: PresentationInterval,
    memoryHandoff?: FrameMemoryHandoff
  ) => Promise<void>;
  submitVideoFrame: (
    frame: VideoFrame,
    timing: PresentationInterval,
    rotation?: VideoRotation,
    memoryHandoff?: FrameMemoryHandoff
  ) => Promise<void>;
  finish: (presentationEndUs: number) => Promise<Uint8Array>;
  finishBlob: (presentationEndUs: number) => Promise<Blob>;
  /** Signals the first asynchronous worker failure to the decoder immediately. */
  failureSignal: AbortSignal;
  /** Release conversion-scoped reservations after the Worker pool is terminated. */
  dispose: () => void;
  /** Successful worker payloads, before presentation coalescing. */
  readonly encodedFrames: number;
  /** Physical ANMF records, including long-hold continuations. */
  readonly emittedFrames: number;
}

interface OutstandingTask {
  reservation: FrameMemoryReservation;
  state: 'active' | 'result';
}

/**
 * Accepts one frame at a time during decode. submit() resolves after the
 * encoder accepts ownership within its limits. finish() waits for encoding
 * and ordered mux completion.
 *
 * @returns { submit, finish } — submit frames during decode, call finish after
 */
export function createStreamingWebpEncoder(
  pool: WebpWorkerPool,
  width: number,
  height: number,
  quality: BaseEncoderOptions['quality'],
  totalFrames: number,
  onProgress?: ProgressCallback,
  limits?: OutputLimitOverrides,
  signal?: AbortSignal,
  sharedMemoryBudget?: WebpFrameMemoryBudget,
  profileOperation?: ProfileOperationRecorder,
  playCount = 0,
  clipMs?: number
): StreamingWebpEncoder {
  const qualityF = getCanvasWebpQuality(quality);

  // The caller owns this conversion-scoped pool and its teardown. A pool may
  // still have 0 workers if all Worker() init attempts failed (e.g. CSP blocks).
  if (pool.activeWorkers === 0) {
    throw new Error('Worker pool has no active workers');
  }

  const muxer = new StreamingWebpMuxer(width, height, limits, profileOperation, playCount);
  const resultBuffer = new Map<number, FrameEncodeResult>();
  let nextExpectedId = 0;
  let submittedCount = 0;
  let encodedCount = 0;
  let firstEncodeError: Error | null = null;
  const inFlight = new Set<Promise<void>>();
  const outstandingTasks = new Map<number, OutstandingTask>();
  const failureController = new AbortController();
  let admissionBusy = false;
  const admissionWaiters: Array<{
    reject: (error: unknown) => void;
    resolve: () => void;
  }> = [];
  const ownsMemoryBudget = sharedMemoryBudget === undefined;
  const memoryBudget =
    sharedMemoryBudget ??
    new WebpFrameMemoryBudget({
      codedWidth: width,
      codedHeight: height,
      displayWidth: width,
      displayHeight: height,
      targetWidth: width,
      targetHeight: height,
      workerCount: pool.activeWorkers,
      sourceHeadroomFrames: 1,
    });
  const maxOutstanding = memoryBudget.maxOutstandingTasks;

  const cancellationError = (): unknown =>
    signal?.reason ?? new DOMException('Cancelled', 'AbortError');

  const handleAbort = (): void => {
    const error = cancellationError();
    memoryBudget.closeTargetGate(error);
    for (const waiter of admissionWaiters.splice(0)) waiter.reject(error);
  };
  if (signal?.aborted) handleAbort();
  else signal?.addEventListener('abort', handleAbort, { once: true });

  const acquireAdmission = async (): Promise<void> => {
    if (signal?.aborted) throw cancellationError();
    if (!admissionBusy) {
      admissionBusy = true;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      admissionWaiters.push({ reject, resolve });
    });
  };

  const releaseAdmission = (): void => {
    const next = admissionWaiters.shift();
    if (next) next.resolve();
    else admissionBusy = false;
  };

  const awaitWithCancellation = async <T>(work: Promise<T>): Promise<T> => {
    if (signal?.aborted) throw cancellationError();
    if (!signal) {
      return await work;
    }
    let removeAbortListener = (): void => {};
    try {
      return await Promise.race([
        work,
        new Promise<never>((_resolve, reject) => {
          const onAbort = (): void => reject(cancellationError());
          removeAbortListener = () => signal.removeEventListener('abort', onAbort);
          signal.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
    } finally {
      removeAbortListener();
    }
  };

  const awaitCapacityChange = async (): Promise<void> => {
    await awaitWithCancellation(Promise.race([...inFlight]));
  };

  const retainedResultBytes = (bitstream: Uint8Array): number =>
    bitstream.buffer instanceof ArrayBuffer ? bitstream.buffer.byteLength : bitstream.byteLength;

  function flushResultsToMuxer(): void {
    while (resultBuffer.has(nextExpectedId)) {
      const r = resultBuffer.get(nextExpectedId)!;
      if (r.bitstream.length > 0) {
        muxer.addPresentationFrame(r.bitstream, r.timing, r.iccProfile ?? null, true);
      }
      resultBuffer.delete(nextExpectedId);
      const task = outstandingTasks.get(nextExpectedId);
      task?.reservation.release();
      outstandingTasks.delete(nextExpectedId);
      nextExpectedId++;
    }
  }

  function discardCompletedResults(): void {
    resultBuffer.clear();
    for (const [id, task] of outstandingTasks) {
      if (task.state !== 'result') continue;
      task.reservation.release();
      outstandingTasks.delete(id);
    }
  }

  function recordEncodeFailure(error: unknown, encodeId: number): Error {
    const normalized = error instanceof Error ? error : new Error(String(error));
    if (!firstEncodeError) {
      firstEncodeError = normalized;
      failureController.abort(normalized);
      memoryBudget.closeTargetGate(normalized);
      discardCompletedResults();
    }
    logger.warn('encoders', 'worker-encode-failed', {
      encodeId,
      error: normalized.message,
    });
    return normalized;
  }

  const submitTask = async (
    input:
      | { kind: 'rgba'; rgbaData: Uint8Array }
      | { kind: 'frame'; frame: VideoFrame; rotation?: VideoRotation | undefined },
    timing: PresentationInterval,
    memoryHandoff?: FrameMemoryHandoff
  ): Promise<void> => {
    const queueStart = profileOperation ? performance.now() : null;
    let reservation: FrameMemoryReservation | null = null;
    let poolOwnsInput = false;
    let admissionAcquired = false;
    try {
      await acquireAdmission();
      admissionAcquired = true;
      while (submittedCount - nextExpectedId >= maxOutstanding) {
        if (firstEncodeError) throw firstEncodeError;
        if (signal?.aborted) signal.throwIfAborted();
        if (inFlight.size === 0) {
          throw new Error('WebP encoder cannot advance the ordered result queue');
        }
        await awaitCapacityChange();
      }
      if (firstEncodeError) throw firstEncodeError;
      if (signal?.aborted) signal.throwIfAborted();

      reservation = memoryHandoff?.take() ?? (await memoryBudget.acquireTarget());
      if (firstEncodeError) throw firstEncodeError;
      if (signal?.aborted) signal.throwIfAborted();

      const id = submittedCount++;
      const task: PoolEncodeTask =
        input.kind === 'frame'
          ? {
              id,
              frame: input.frame,
              width,
              height,
              quality: qualityF,
              ...(input.rotation !== undefined ? { rotation: input.rotation } : {}),
            }
          : {
              id,
              rgbaData: input.rgbaData,
              width,
              height,
              quality: qualityF,
            };
      outstandingTasks.set(id, { reservation, state: 'active' });
      if (queueStart !== null)
        profileOperation?.('encoderQueueWait', performance.now() - queueStart);
      const encodingStart = profileOperation ? performance.now() : null;

      const promise = pool
        .encode(task)
        .then((result: EncodeTaskResult) => {
          if (encodingStart !== null)
            profileOperation?.('webpEncoding', performance.now() - encodingStart);
          if (result.id !== id) {
            throw new Error(`Invalid WebP worker response for task ${id}`);
          }
          const outstanding = outstandingTasks.get(id);
          if (!outstanding || firstEncodeError) return;
          const { bitstream, iccProfile } = result;
          let resultBytes = retainedResultBytes(bitstream);
          // A transferred Canvas container can back both views while they wait for the muxer.
          if (
            iccProfile &&
            (!(bitstream.buffer instanceof ArrayBuffer) || iccProfile.buffer !== bitstream.buffer)
          ) {
            resultBytes += retainedResultBytes(iccProfile);
          }
          if (!outstanding.reservation.completeTarget(resultBytes)) {
            throw new WebpFrameMemoryLimitError(
              'WebP frame memory limit exceeded by encoded results'
            );
          }
          outstanding.state = 'result';
          if (result.bitstream.length > 0) encodedCount++;
          resultBuffer.set(result.id, {
            bitstream: result.bitstream,
            iccProfile: result.iccProfile,
            timing,
          });
          flushResultsToMuxer();

          if (onProgress) {
            const completedFrames = nextExpectedId;
            const encodePct =
              totalFrames > 0 ? Math.round((completedFrames / totalFrames) * 40) : 0;
            onProgress({
              phase: 'encoding',
              progress: 50 + Math.min(40, encodePct),
              fps: 0,
              etaSeconds: null,
              memoryMB: null,
              ...(clipMs !== undefined
                ? { outputSizeWarning: muxer.projectsOverBudget(clipMs) }
                : {}),
              currentFrame: completedFrames,
              totalFrames,
            });
          }
        })
        .catch((error: unknown) => {
          recordEncodeFailure(error, id);
        })
        .finally(() => {
          inFlight.delete(promise);
          const outstanding = outstandingTasks.get(id);
          if (outstanding?.state === 'active') {
            outstanding.reservation.release();
            outstandingTasks.delete(id);
          }
        });

      inFlight.add(promise);
      poolOwnsInput = true;
    } catch (error) {
      reservation?.release();
      if (!poolOwnsInput) {
        if (input.kind === 'frame') {
          try {
            input.frame.close();
          } catch {
            // Already closed or detached.
          }
        } else if (input.rgbaData.byteLength > 0) {
          globalBufferPool.release(input.rgbaData);
        }
      }
      throw error;
    } finally {
      if (admissionAcquired) releaseAdmission();
    }
  };

  const submit = async (
    rgbaData: Uint8Array,
    timing: PresentationInterval,
    memoryHandoff?: FrameMemoryHandoff
  ): Promise<void> => submitTask({ kind: 'rgba', rgbaData }, timing, memoryHandoff);

  const submitVideoFrame = async (
    frame: VideoFrame,
    timing: PresentationInterval,
    rotation?: VideoRotation,
    memoryHandoff?: FrameMemoryHandoff
  ): Promise<void> => submitTask({ kind: 'frame', frame, rotation }, timing, memoryHandoff);

  const finishInput = async (presentationEndUs: number): Promise<void> => {
    await awaitWithCancellation(Promise.allSettled([...inFlight]));

    if (firstEncodeError) {
      discardCompletedResults();
      throw firstEncodeError;
    }

    flushResultsToMuxer();

    if (nextExpectedId !== submittedCount || resultBuffer.size > 0) {
      discardCompletedResults();
      throw new Error('WebP encoder finished with a missing ordered result');
    }

    if (encodedCount === 0) {
      throw new Error('No frames encoded for streaming WebP encoding');
    }

    muxer.finishPresentation(presentationEndUs);
  };

  const finish = async (presentationEndUs: number): Promise<Uint8Array> => {
    await finishInput(presentationEndUs);
    return await muxer.finish(signal);
  };

  const finishBlob = async (presentationEndUs: number): Promise<Blob> => {
    await finishInput(presentationEndUs);
    return muxer.finishBlob(signal);
  };

  const dispose = (): void => {
    signal?.removeEventListener('abort', handleAbort);
    const disposedError = new Error('Streaming WebP encoder disposed');
    for (const waiter of admissionWaiters.splice(0)) waiter.reject(disposedError);
    admissionBusy = false;
    discardCompletedResults();
    for (const task of outstandingTasks.values()) task.reservation.release();
    outstandingTasks.clear();
    if (ownsMemoryBudget) memoryBudget.dispose();
  };

  return {
    submit,
    submitVideoFrame,
    finish,
    finishBlob,
    failureSignal: failureController.signal,
    dispose,
    get encodedFrames() {
      return encodedCount;
    },
    get emittedFrames() {
      return muxer.frames;
    },
  };
}
