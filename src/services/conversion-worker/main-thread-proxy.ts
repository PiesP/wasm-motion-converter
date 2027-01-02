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
import { isBoundedCodecDescription } from '@services/codec-description';
import {
  clearLastConversionProfileReport,
  setLastConversionProfileReport,
} from '@services/conversion-profile-store';
import type { GifJobIdentity } from '@services/gif-chunk-store';
import {
  createModuleWorker,
  getNativeScriptURLPolicyFactory,
  type ScriptURLPolicy,
} from '@services/native-script-url';
import { getCompiledOwnedDemuxModule } from '@services/owned-demux-module-state';
import { copyOwnedInputIndex } from '@services/owned-input-index-cache';
import type { OwnedInputIndexSnapshot } from '@services/owned-input-index-cache';
import type { OwnedVp8FailureKind } from '@services/owned-vp8-errors';
import { discardOwnedVp8Module, waitForOwnedVp8Load } from '@services/owned-vp8-module-state';
import { resolveConversionDimensions } from '@services/video-dimensions';
import type { ConversionProgress, ProgressCallback } from '@t/conversion-types';
import { WORKER_MAX_MEMORY_MB, WORKER_PIPELINE_TIMEOUT_MS } from '@utils/constants';
import { logger } from '@utils/logger';

import { buildConversionRequest } from './build-conversion-request';
import { isWorkerResponse } from './guards';
import type {
  OwnedDemuxFailureKind,
  SerializedConversionOptions,
  SerializedDecoderConfig,
  WorkerRequest,
} from './types';
// eslint-disable-next-line import/default -- Vite generates the URL module's default export.
import conversionWorkerAsset from './worker.ts?worker&url';

let conversionWorkerPolicy: ScriptURLPolicy | undefined;

function createConversionWorker(): Worker {
  const url = new URL(conversionWorkerAsset, import.meta.url);
  const factory = getNativeScriptURLPolicyFactory();
  if (!factory) return createModuleWorker(url);
  if (url.origin !== location.origin) throw new TypeError('Unexpected conversion worker origin');

  const expected = url.href;
  conversionWorkerPolicy ??= factory.createPolicy('dropconvert-conversion-worker', {
    createScriptURL(input) {
      if (input !== expected) throw new TypeError('Unexpected conversion worker URL');
      return input;
    },
  });
  return createModuleWorker(conversionWorkerPolicy.createScriptURL(expected));
}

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
    readonly ownedVp8FailureKind?: 'resource'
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
 * @returns The persisted byte count for a document GIF, otherwise a GIF Blob or owned ArrayBuffer
 */
export function runPipelineViaWorker(
  input: ArrayBuffer | Blob,
  config: SerializedDecoderConfig,
  options: SerializedConversionOptions,
  onProgress: ProgressCallback,
  signal?: AbortSignal,
  duration?: number,
  framerate?: number
): Promise<ArrayBuffer | Blob>;
export function runPipelineViaWorker(
  input: ArrayBuffer | Blob,
  config: SerializedDecoderConfig,
  options: SerializedConversionOptions,
  onProgress: ProgressCallback,
  signal: AbortSignal | undefined,
  duration: number | undefined,
  framerate: number | undefined,
  documentGif: GifJobIdentity
): Promise<number>;
export async function runPipelineViaWorker(
  input: ArrayBuffer | Blob,
  config: SerializedDecoderConfig,
  options: SerializedConversionOptions,
  onProgress: ProgressCallback,
  signal?: AbortSignal,
  duration?: number,
  framerate?: number,
  documentGif?: GifJobIdentity
): Promise<ArrayBuffer | Blob | number> {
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

  return new Promise<ArrayBuffer | Blob | number>((resolve, reject) => {
    const requestId = crypto.randomUUID();

    // Classify synchronous Worker construction failures as unavailability.
    let worker: Worker;
    try {
      worker = createConversionWorker();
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
    let timedOut = false;
    const timeoutId = setTimeout(() => {
      timedOut = true;
      cleanup();
      worker.terminate();
      reject(new WorkerTimeoutError(WORKER_PIPELINE_TIMEOUT_MS));
    }, WORKER_PIPELINE_TIMEOUT_MS);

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
      onProgress({ ...update, progress: lastDeliveredPercent });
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
          if (settled || timedOut) {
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
    let settled = false;
    const onAbort = () => {
      if (settled || timedOut) return;
      settled = true;
      cleanup();
      worker.terminate();
      reject(new DOMException('Cancelled', 'AbortError'));
    };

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
      if (settled || timedOut) return;

      // Runtime guard: validate message shape before processing.
      // Malformed responses (null, arrays, primitives, missing fields)
      // are silently ignored.
      if (!isWorkerResponse(event.data)) return;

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
            ...(response.outputSizeWarning !== undefined
              ? { outputSizeWarning: response.outputSizeWarning }
              : {}),
            consumedChunks: response.consumedChunks,
            decodedFrames: response.decodedFrames,
            selectedFrames: response.selectedFrames,
            encodedFrames: response.encodedFrames,
            emittedFrames: response.emittedFrames,
            gifRetainedMappedFrames: response.gifRetainedMappedFrames,
            gifRetainedImageDataWrites: response.gifRetainedImageDataWrites,
            gifRetainedWasmCapacityBytes: response.gifRetainedWasmCapacityBytes,
            gifPooledWasmCapacityBytes: response.gifPooledWasmCapacityBytes,
            currentFrame: response.currentFrame,
            totalFrames: response.totalFrames,
            outputFrames: response.outputFrames,
            elapsedMs: response.elapsedMs,
          });
          break;
        }

        case 'persisted': {
          settled = true;
          cleanup();
          worker.terminate();
          if (documentGif) resolve(response.bytes);
          else
            reject(new WorkerPipelineError('INVALID_RESPONSE', 'Unexpected stored GIF response'));
          break;
        }
        case 'complete': {
          settled = true;
          cleanup();
          if (response.profile) {
            setLastConversionProfileReport(response.profile);
          }
          // Terminate immediately — transfer is complete once message received.
          // Deferring with queueMicrotask can race with consumer .then() handlers.
          worker.terminate();
          if (documentGif)
            reject(new WorkerPipelineError('INVALID_RESPONSE', 'Missing stored GIF receipt'));
          else resolve(response.outputBuffer);
          break;
        }

        case 'error': {
          settled = true;
          cleanup();
          worker.terminate();

          if (response.code === 'CANCELLED') {
            reject(new DOMException('Cancelled', 'AbortError'));
          } else if (response.code === 'OUT_OF_MEMORY') {
            const { ownedVp8FailureKind } = response;
            reject(
              new WorkerMemoryLimitError(
                response.message,
                response.demuxFailureKind === 'resource' ? 'resource' : undefined,
                ownedVp8FailureKind === 'resource' ? 'resource' : undefined
              )
            );
          } else {
            reject(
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
          response satisfies never;
          break;
        }
      }
    };

    // Handle worker errors
    worker.onerror = (error) => {
      if (settled || timedOut) return;
      settled = true;
      cleanup();
      worker.terminate();
      if (!workerReady) {
        reject(new WorkerUnavailableError(error.message));
      } else {
        reject(new WorkerPipelineError('WORKER_RUNTIME_ERROR', error.message));
      }
    };

    // Keep the selected-file master in this realm. A conversion gets one owned
    // copy, transferred only after Worker construction and abort registration.
    let indexSnapshot: OwnedInputIndexSnapshot | null;
    try {
      indexSnapshot =
        input instanceof Blob
          ? copyOwnedInputIndex(input, config.description?.byteLength ?? 0, options.trimStart)
          : null;
    } catch (error) {
      settled = true;
      cleanup();
      worker.terminate();
      reject(error);
      return;
    }
    const demuxModule = getCompiledOwnedDemuxModule();
    // Blob handles use structured cloning and remain available for startup
    // fallback. ArrayBuffer ownership moves to the worker through the transfer list.
    const startMsg: WorkerRequest = {
      type: 'start',
      requestId,
      ...(input instanceof Blob ? { inputBlob: input } : { inputBuffer: input }),
      config,
      options,
      ...(duration !== undefined ? { duration } : {}),
      ...(framerate !== undefined ? { framerate } : {}),
      ...(indexSnapshot ? { indexSnapshot } : {}),
      ...(documentGif ? { documentGif } : {}),
      ...(demuxModule ? { demuxModule } : {}),
    };
    try {
      worker.postMessage(startMsg, [
        ...(input instanceof ArrayBuffer ? [input] : []),
        ...(indexSnapshot ? [indexSnapshot.bytes] : []),
      ]);
    } catch (error) {
      settled = true;
      cleanup();
      worker.terminate();
      reject(new WorkerUnavailableError(getErrorMessage(error), { cause: error }));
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
