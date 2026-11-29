// SPDX-License-Identifier: MIT
// Copyright (c) 2025-2026 PiesP

/**
 * Main Thread Proxy — provides a drop-in async interface for the worker pipeline.
 *
 * Wraps Worker lifecycle (create, communicate, terminate) and provides
 * an async function matching the current pipeline signature:
 *   runPipeline(input, config, options, callbacks) → Promise<ArrayBuffer | Blob>
 *
 * Features:
 * - Clones Blob handles for lazy reads or transfers owned ArrayBuffers
 * - Throttled progress callbacks to the main thread
 * - Main-thread fallback only when Worker construction or bootstrap is unavailable
 * - Aborting the request terminates its dedicated Worker
 * - Timeout protection: terminates worker and rejects if conversion hangs
 */

import { getErrorMessage } from '@piesp/browser-core/error';
import { isRecord } from '@piesp/browser-core/util';
import { isBoundedCodecDescription } from '@services/codec-description';
import {
  clearLastConversionProfileReport,
  setLastConversionProfileReport,
} from '@services/conversion-profile-store';
import { resolveConversionDimensions } from '@services/frame-utils';
import type { GifOutputPart } from '@services/gif-encoder-service';
import { copyOwnedInputIndex } from '@services/owned-input-index-cache';
import type { OwnedInputIndexSnapshot } from '@services/owned-input-index-cache';
import type { OwnedVp8FailureKind } from '@services/owned-vp8-errors';
import { discardOwnedVp8Module, waitForOwnedVp8Load } from '@services/owned-vp8-module-state';
import type { ConversionProgress, ProgressCallback } from '@t/conversion-types';
import { WORKER_MAX_MEMORY_MB, WORKER_PIPELINE_TIMEOUT_MS } from '@utils/constants';
import { logger } from '@utils/logger';

import { buildConversionRequest } from './build-conversion-request';
import { isWorkerResponse } from './guards';
import type {
  GifPartsSummary,
  OwnedDemuxFailureKind,
  SerializedConversionOptions,
  SerializedDecoderConfig,
  WorkerRequest,
} from './types';

/**
 * Error thrown when a worker operation exceeds the timeout.
 */
export class WorkerTimeoutError extends Error {
  readonly code = 'TIMEOUT' as const;
  constructor(ms: number) {
    super(`Worker timed out after ${ms}ms`);
    this.name = 'WorkerTimeoutError';
  }
}

/** A worker reached its conservative memory budget and must not be retried. */
export class WorkerMemoryLimitError extends Error {
  readonly code = 'OUT_OF_MEMORY' as const;
  constructor(
    message: string,
    readonly demuxFailureKind?: 'resource',
    readonly ownedVp8FailureKind?: 'resource' | 'output-limit'
  ) {
    super(`Worker ran out of memory: ${message}`);
    this.name = 'WorkerMemoryLimitError';
  }
}

/** A Worker could not be constructed, loaded, or reached during bootstrap. */
export class WorkerUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(`Worker unavailable: ${message}`, options);
    this.name = 'WorkerUnavailableError';
  }
}

/** The Worker started successfully but rejected the conversion itself. */
export class WorkerPipelineError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly demuxFailureKind?: OwnedDemuxFailureKind,
    readonly ownedVp8FailureKind?: OwnedVp8FailureKind
  ) {
    super(`Worker error: ${message}`);
    this.name = 'WorkerPipelineError';
  }
}

/**
 * Runs the conversion pipeline via a Web Worker.
 *
 * @param input - Blob/File for on-demand reads, or an ArrayBuffer transferred to the worker
 * @param config - Serialized decoder configuration
 * @param options - Conversion options (format, quality, scale, etc.)
 * @param onProgress - Progress callback (throttled to ~100ms)
 * @param signal - Abort signal for cancellation
 * @returns Promise resolving to the output GIF Blob or owned ArrayBuffer
 */
export async function runPipelineViaWorker(
  input: ArrayBuffer | Blob,
  config: SerializedDecoderConfig,
  options: SerializedConversionOptions,
  onProgress: ProgressCallback,
  signal?: AbortSignal,
  duration?: number,
  framerate?: number
): Promise<ArrayBuffer | Blob> {
  const result = await dispatchWorker(
    input,
    config,
    options,
    onProgress,
    signal,
    duration,
    framerate
  );
  if (!(result instanceof ArrayBuffer) && !(result instanceof Blob)) {
    throw new Error('Expected a single conversion output');
  }
  return result;
}

type SaveGifPart = (part: GifOutputPart, signal: AbortSignal) => Promise<void>;

export async function runGifPartsViaWorker(
  input: Blob,
  config: SerializedDecoderConfig,
  options: SerializedConversionOptions,
  onProgress: ProgressCallback,
  savePart: SaveGifPart,
  signal?: AbortSignal,
  duration?: number,
  framerate?: number
): Promise<GifPartsSummary> {
  if (options.format !== 'gif' || !resolveConversionDimensions(config, options)) {
    throw new Error('Invalid GIF parts conversion configuration');
  }
  const result = await dispatchWorker(
    input,
    config,
    options,
    onProgress,
    signal,
    duration,
    framerate,
    savePart
  );
  if (result instanceof ArrayBuffer || result instanceof Blob) {
    throw new Error('Expected a GIF parts summary');
  }
  return result;
}

async function dispatchWorker(
  input: Blob | ArrayBuffer,
  config: SerializedDecoderConfig,
  options: SerializedConversionOptions,
  onProgress: ProgressCallback,
  signal?: AbortSignal,
  duration?: number,
  framerate?: number,
  savePart?: SaveGifPart
): Promise<ArrayBuffer | Blob | GifPartsSummary> {
  clearLastConversionProfileReport();
  if (!isBoundedCodecDescription(config.description)) {
    throw new Error('Invalid worker codec description');
  }
  // A cancelled request must not turn a construction failure into fallback.
  if (signal?.aborted) {
    throw new DOMException('Cancelled', 'AbortError');
  }

  // A dedicated Worker cannot reuse the main realm's compiled module. Wait
  // for the previous loader and give up the cached source before dispatch.
  const previousLoad = waitForOwnedVp8Load(signal);
  if (previousLoad) await previousLoad;
  signal?.throwIfAborted();
  discardOwnedVp8Module();

  return new Promise<ArrayBuffer | Blob | GifPartsSummary>((resolve, reject) => {
    const requestId = crypto.randomUUID();

    // Classify synchronous Worker construction failures as unavailability.
    let worker: Worker;
    try {
      worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
    } catch (error) {
      reject(new WorkerUnavailableError(getErrorMessage(error), { cause: error }));
      return;
    }
    let workerReady = false;

    let lastProgressTime = Number.NEGATIVE_INFINITY;
    let lastDeliveredPercent = 0;
    let pendingProgress: ConversionProgress | null = null;
    let pendingProgressTimer: ReturnType<typeof setTimeout> | null = null;
    const clearPendingProgress = () => {
      if (pendingProgressTimer !== null) clearTimeout(pendingProgressTimer);
      pendingProgressTimer = null;
      pendingProgress = null;
    };

    // Timeout guard: terminate worker and reject if it hangs
    let settled = false;
    const sinkController = savePart ? new AbortController() : undefined;
    let pendingSave: Promise<void> | null = null;
    let savedParts = 0;
    let savedFrames = 0;
    let savedEndCs = 0;
    const timeoutId = setTimeout(
      () => fail(new WorkerTimeoutError(WORKER_PIPELINE_TIMEOUT_MS)),
      WORKER_PIPELINE_TIMEOUT_MS
    );

    function fail(error: unknown): void {
      if (settled) return;
      settled = true;
      cleanup();
      worker.terminate();
      sinkController?.abort(error);
      // The main sink may still be closing or rolling back a file. Its owner
      // stays active until it settles, even though the Worker is already gone.
      if (pendingSave)
        void pendingSave.then(
          () => reject(error),
          () => reject(error)
        );
      else reject(error);
    }

    // Clear timeout and remove abort listener — shared cleanup for all terminal paths
    const cleanup = () => {
      clearTimeout(timeoutId);
      clearPendingProgress();
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    // Deliver at most one latest update per interval while the conversion is active.
    const deliverProgress = (update: ConversionProgress) => {
      lastProgressTime = performance.now();
      lastDeliveredPercent = Math.max(lastDeliveredPercent, update.progress);
      try {
        onProgress({ ...update, progress: lastDeliveredPercent });
      } catch (error) {
        fail(error);
      }
    };
    const throttledProgress = (update: ConversionProgress) => {
      const now = performance.now();
      if (now - lastProgressTime >= 100 || update.progress === 100) {
        clearPendingProgress();
        deliverProgress(update);
        return;
      }
      pendingProgress = update;
      pendingProgressTimer ??= setTimeout(
        () => {
          pendingProgressTimer = null;
          if (settled) {
            pendingProgress = null;
            return;
          }
          const latest = pendingProgress;
          pendingProgress = null;
          if (latest) deliverProgress(latest);
        },
        Math.max(1, Math.ceil(100 - (now - lastProgressTime)))
      );
    };

    // Abort terminates this request's dedicated Worker. Register the listener
    // before checking for a signal that has already been aborted.
    const onAbort = () => fail(new DOMException('Cancelled', 'AbortError'));

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) {
        // Signal was already aborted — the { once: true } listener may have
        // fired synchronously during registration. The settled guard
        // prevents double rejection regardless.
        onAbort();
        return;
      }
    }

    // Handle messages from the worker
    worker.onmessage = (event: MessageEvent<unknown>) => {
      // Ignore messages after timeout — worker is already terminated
      if (settled) return;

      // Runtime guard: validate message shape before processing.
      // Malformed responses (null, arrays, primitives, missing fields)
      // are silently ignored.
      if (!isWorkerResponse(event.data)) {
        if (
          savePart &&
          isRecord(event.data) &&
          event.data.requestId === requestId &&
          (event.data.type === 'gif-part' || event.data.type === 'gif-parts-complete')
        ) {
          fail(new Error('Invalid GIF part response'));
        }
        return;
      }

      const response = event.data;
      const isInstanceMessage =
        response.type === 'ready' || (response.type === 'log' && response.requestId === '');
      if (response.requestId !== requestId && !isInstanceMessage) return;

      switch (response.type) {
        case 'ready': {
          workerReady = true;
          break;
        }
        case 'progress': {
          throttledProgress({
            // phase is now the proper union type from WorkerResponse — no cast needed
            phase: response.phase,
            progress: response.percent,
            fps: response.fps,
            etaSeconds: response.etaSeconds ?? null,
            memoryMB: response.memoryMB,
            accountedMemoryMB: response.accountedMemoryMB,
            consumedChunks: response.consumedChunks,
            decodedFrames: response.decodedFrames,
            selectedFrames: response.selectedFrames,
            encodedFrames: response.encodedFrames,
            emittedFrames: response.emittedFrames,
            gifRetainedMappedFrames: response.gifRetainedMappedFrames,
            gifRetainedImageDataWrites: response.gifRetainedImageDataWrites,
            gifRetainedWasmCapacityBytes: response.gifRetainedWasmCapacityBytes,
            currentFrame: response.currentFrame,
            totalFrames: response.totalFrames,
            outputFrames: response.outputFrames,
            elapsedMs: response.elapsedMs,
          });
          break;
        }

        case 'gif-part': {
          const part = response.part;
          if (
            !savePart ||
            !sinkController ||
            pendingSave ||
            part.index !== savedParts + 1 ||
            part.startCs !== savedEndCs ||
            part.frameCount > options.maxFrames ||
            part.bytes.byteLength > options.maxOutputBytes ||
            !Number.isSafeInteger(savedFrames + part.frameCount)
          ) {
            fail(new Error('Unexpected GIF part or discontinuous output'));
            break;
          }
          // Publish the pending promise before calling a sink that may cancel synchronously.
          pendingSave = Promise.resolve().then(() => {
            sinkController.signal.throwIfAborted();
            return savePart(part, sinkController.signal);
          });
          void pendingSave.then(() => {
            if (settled) return;
            pendingSave = null;
            savedParts++;
            savedFrames += part.frameCount;
            savedEndCs = part.endCs;
            try {
              worker.postMessage({
                type: 'gif-part-saved',
                requestId,
                index: part.index,
              } satisfies WorkerRequest);
            } catch (error) {
              fail(error);
            }
          }, fail);
          break;
        }
        case 'gif-parts-complete': {
          if (
            !savePart ||
            pendingSave ||
            response.partCount !== savedParts ||
            response.frameCount !== savedFrames
          ) {
            fail(new Error('Incomplete GIF parts conversion'));
            break;
          }
          settled = true;
          cleanup();
          worker.terminate();
          resolve({ partCount: savedParts, frameCount: savedFrames });
          break;
        }
        case 'complete': {
          if (savePart) {
            fail(new Error('Worker returned a single output during GIF parts conversion'));
            break;
          }
          settled = true;
          cleanup();
          if (response.profile) {
            setLastConversionProfileReport(response.profile);
          }
          // Terminate immediately — the receiver owns the result after delivery.
          // Deferring with queueMicrotask can race with consumer .then() handlers.
          worker.terminate();
          resolve(response.outputBuffer);
          break;
        }

        case 'error': {
          if (response.code === 'CANCELLED') {
            fail(new DOMException('Cancelled', 'AbortError'));
          } else if (response.code === 'OUT_OF_MEMORY') {
            const { ownedVp8FailureKind } = response;
            fail(
              new WorkerMemoryLimitError(
                response.message,
                response.demuxFailureKind === 'resource' ? 'resource' : undefined,
                ownedVp8FailureKind === 'resource' || ownedVp8FailureKind === 'output-limit'
                  ? ownedVp8FailureKind
                  : undefined
              )
            );
          } else {
            fail(
              new WorkerPipelineError(
                response.code,
                response.message,
                response.demuxFailureKind,
                response.ownedVp8FailureKind
              )
            );
          }
          break;
        }

        case 'log': {
          logger[response.level](response.category, response.message, {
            source: 'worker',
            requestId: response.requestId || null,
          });
          break;
        }

        default: {
          // Exhaustive check
          const _exhaustiveCheck: never = response;
          void _exhaustiveCheck;
          break;
        }
      }
    };

    // Handle worker errors
    worker.onerror = (error) => {
      if (!workerReady) fail(new WorkerUnavailableError(error.message));
      else fail(new WorkerPipelineError('WORKER_RUNTIME_ERROR', error.message));
    };
    worker.onmessageerror = () => fail(new Error('Conversion worker message could not be decoded'));

    // Keep the selected Blob in this realm and copy only the index snapshot
    // for transfer after Worker construction and abort registration.
    let indexSnapshot: OwnedInputIndexSnapshot | null;
    try {
      indexSnapshot =
        input instanceof Blob
          ? copyOwnedInputIndex(input, config.description?.byteLength ?? 0, options.trimStart)
          : null;
    } catch (error) {
      fail(error);
      return;
    }
    // Blob handles use structured cloning and remain available for startup
    // fallback. ArrayBuffer ownership moves to the worker through the transfer list.
    const startMsg: WorkerRequest = {
      type: 'start',
      ...(savePart ? { outputMode: 'gif-parts' as const } : {}),
      requestId,
      ...(input instanceof Blob
        ? { inputBlob: savePart ? input.slice(0, input.size, input.type) : input }
        : { inputBuffer: input }),
      config,
      options,
      ...(duration !== undefined ? { duration } : {}),
      ...(framerate !== undefined ? { framerate } : {}),
      ...(indexSnapshot ? { indexSnapshot } : {}),
    };
    try {
      worker.postMessage(startMsg, [
        ...(input instanceof ArrayBuffer ? [input] : []),
        ...(indexSnapshot ? [indexSnapshot.bytes] : []),
      ]);
    } catch (error) {
      fail(new WorkerUnavailableError(getErrorMessage(error), { cause: error }));
    }
  });
}

/**
 * Worker-enabled pipeline interface that matches the existing pipeline signature.
 *
 * Use this as a drop-in replacement for runConversionPipeline when you want
 * to offload the conversion to a Web Worker.
 *
 * Falls back to the main-thread pipeline after a construction failure,
 * an error before the ready message, or failure to send the start message.
 * Fallback requires an attached input buffer or the original Blob.
 */
export async function runPipelineWithFallback(
  input: ArrayBuffer | Blob,
  config: SerializedDecoderConfig,
  options: SerializedConversionOptions,
  onProgress: ProgressCallback,
  signal?: AbortSignal,
  inputBlob?: Blob,
  duration?: number,
  framerate?: number
): Promise<ArrayBuffer | Blob> {
  // Reject untrusted display-aspect metadata before allocating a Worker or
  // transferring the input buffer. The worker pipeline repeats this check
  // after demux as defense in depth.
  if (!resolveConversionDimensions(config, options)) {
    throw new Error('Unable to determine video dimensions');
  }

  try {
    return await runPipelineViaWorker(
      input,
      config,
      options,
      onProgress,
      signal,
      duration,
      framerate
    );
  } catch (workerError) {
    // Conversion, timeout, cancellation, and resource failures are input/runtime
    // failures, not capability failures. Retrying them on the main thread would
    // process hostile media twice and bypass the Worker's isolation/timeout.
    if (!(workerError instanceof WorkerUnavailableError)) {
      throw workerError;
    }

    // Fall back to the main thread without allocating another full-file copy.
    // Reuse an attached buffer when Worker startup failed before transfer;
    // otherwise let the owned demux host read the original Blob lazily.
    const fallbackBuffer = input instanceof ArrayBuffer && input.byteLength > 0 ? input : undefined;
    const fallbackBlob =
      input instanceof Blob ? input : fallbackBuffer === undefined ? inputBlob : undefined;
    if (fallbackBuffer === undefined && fallbackBlob === undefined) {
      throw new Error(
        'Cannot fall back to main thread: inputBuffer is detached and no inputBlob available.'
      );
    }
    logger.warn('general', 'worker.fallback', { error: getErrorMessage(workerError) });

    // Dynamic import to avoid circular dependencies
    const { runConversionPipeline } = await import('@services/conversion-pipeline');

    const request = buildConversionRequest(
      fallbackBuffer,
      options,
      options.maxMemoryMB ?? WORKER_MAX_MEMORY_MB,
      fallbackBlob,
      'input.webm',
      config,
      duration,
      framerate
    );

    return runConversionPipeline(request, onProgress, signal);
  }
}
