// SPDX-License-Identifier: MIT
// Copyright (c) 2025-2026 PiesP

import type { ConvertTabGif } from '@hooks/use-tab-gif-result';
import { getErrorMessage, isCancellationError } from '@piesp/browser-core/error';
import { DecoderInputPacketLimitError } from '@services/conversion-limit-errors';
import { ConversionMemoryLimitError } from '@services/conversion-memory-limit-error';
import { buildConversionRequest } from '@services/conversion-worker/build-conversion-request';
import {
  runPipelineWithFallback,
  WorkerMemoryLimitError,
  WorkerPipelineError,
  WorkerTimeoutError,
} from '@services/conversion-worker/main-thread-proxy';
import type {
  SerializedConversionOptions,
  SerializedDecoderConfig,
} from '@services/conversion-worker/types';
import { validateOutput } from '@services/error-recovery';
import { StoredGifResultLostError } from '@services/gif-document-result';
import { GifStorageQuotaError } from '@services/gif-storage-quota-error';
import { OutputLimitError } from '@services/output-limits';
import { clearOwnedInputSelection } from '@services/owned-input-index-cache';
import {
  ownedVp8FailureKind,
  OWNED_VP8_FAILURE_CODES,
  type OwnedVp8FailureKind,
} from '@services/owned-vp8-errors';
import { resolveConversionDimensions } from '@services/video-dimensions';
import { WebpParallelMemoryLimitError } from '@services/webp-parallel-memory-limit-error';
import { showConfirmation } from '@stores/confirmation-store';
import { conversionSettings } from '@stores/conversion-settings-store';
import {
  appState,
  errorContext,
  inputFile,
  setAppState,
  setConversionOutputSizeWarning,
  setConversionResults,
  setConversionStatusMessage,
  setCurrentFrame,
  setErrorContext,
  setErrorMessage,
  setInputFile,
  setTotalFrames,
  setVideoMetadata,
  setVideoPreviewUrl,
  transitionToState,
  videoMetadata,
} from '@stores/conversion-store';
import type {
  ConversionProgress,
  ConversionResult,
  ConversionSettings,
  ErrorCode,
  ProgressCallback,
  ProgressPhase,
  VideoMetadata,
} from '@t/conversion-types';
import type { TFunction, TranslationKey } from '@t/i18n-types';
import {
  classifyConversionError,
  isKnownConversionErrorCode,
} from '@utils/classify-conversion-error';
import { MEMORY_PRESSURE_TARGET_FPS, WORKER_MAX_MEMORY_MB } from '@utils/constants';
import { focusElementUnlessUserIsEditing, focusPrimaryErrorAction } from '@utils/dom-utils';
import { validateVideoDuration } from '@utils/file-validation';
import { createId, formatBytes } from '@utils/format-utils';
import { getManualFps } from '@utils/frame-rate';
import { logger } from '@utils/logger';
import { checkMemoryForConversion, getMemoryUsageMB } from '@utils/memory-monitor';
import { batch } from 'solid-js';

import {
  buildConversionMemoryPlan,
  resolveMemoryPressureDecimation,
  serializeConversionInputs,
} from './conversion-planning';
import type {
  ConversionIntent,
  ConversionRuntimeController,
} from './use-conversion-runtime-controller';
import { handleFileSelected } from './use-handle-file-selected';

const focusDownloadButton = (): void =>
  focusElementUnlessUserIsEditing('[data-testid="download-result-button"]');

interface KnownConversionFailure {
  code: ErrorCode;
  retryPhase?: 'owned_vp8_initialization' | 'owned_vp8_runtime';
}

function knownConversionFailure(
  code: ErrorCode,
  ownedVp8Kind?: OwnedVp8FailureKind
): KnownConversionFailure {
  if (ownedVp8Kind === 'load' || ownedVp8Kind === 'abi-initialization')
    return { code, retryPhase: 'owned_vp8_initialization' };
  if (ownedVp8Kind === 'trap') return { code, retryPhase: 'owned_vp8_runtime' };
  return { code };
}

function findKnownConversionFailure(error: unknown): KnownConversionFailure | undefined {
  const seen = new Set<Error>();
  let current = error;
  for (let depth = 0; depth < 16 && current instanceof Error && !seen.has(current); depth++) {
    seen.add(current);
    if (current instanceof StoredGifResultLostError) return { code: 'STORED_RESULT_LOST' };
    if (
      current instanceof ConversionMemoryLimitError ||
      current instanceof GifStorageQuotaError ||
      current instanceof OutputLimitError ||
      current instanceof DecoderInputPacketLimitError ||
      current instanceof WorkerMemoryLimitError ||
      current instanceof WorkerTimeoutError
    ) {
      return { code: current.code };
    }
    if (current instanceof WorkerPipelineError && isKnownConversionErrorCode(current.code)) {
      return knownConversionFailure(current.code, current.ownedVp8FailureKind);
    }
    const vp8Failure = ownedVp8FailureKind(current);
    if (vp8Failure === 'cancelled') return { code: 'CANCELLED' };
    if (vp8Failure !== undefined)
      return knownConversionFailure(OWNED_VP8_FAILURE_CODES[vp8Failure], vp8Failure);
    current = current.cause;
  }
  return undefined;
}

function finishConversionRun(runtime: ConversionRuntimeController, intent: ConversionIntent): void {
  const wasCancelled = intent.signal.aborted;
  runtime.finishConversionIntent(intent);
  if (wasCancelled && appState() === 'cancelling') {
    batch(() => {
      runtime.resetRuntimeState();
      setAppState('idle');
    });
    focusElementUnlessUserIsEditing('[data-testid="convert-button"]');
  }
}

export async function handleConvert(
  runtime: ConversionRuntimeController,
  t: TFunction,
  convertTabGif?: ConvertTabGif
): Promise<void> {
  const file = inputFile();
  if (!file) {
    logger.warn('conversion', 'Convert called but no file loaded — conversion skipped', {
      appState: appState(),
      settings: conversionSettings(),
    });
    return;
  }

  // Ignore repeated Convert clicks while the active pipeline is running.
  if (appState() === 'converting') {
    logger.warn('conversion', 'Convert called while already converting — skipping');
    return;
  }
  // Also guard during the analyzing → converting transition
  if (appState() === 'analyzing' || appState() === 'cancelling') {
    logger.warn('conversion', 'Convert called while another operation is settling — skipping');
    return;
  }
  const intent = runtime.beginConversionIntent();
  if (!intent) {
    logger.warn('conversion', 'Convert called while another request is being prepared — skipping');
    return;
  }

  const settings = conversionSettings();
  const metadata = videoMetadata();

  try {
    const knownDurationMs =
      metadata && Number.isFinite(metadata.duration) && metadata.duration > 0
        ? metadata.duration * 1000
        : undefined;
    const durationValidation = await validateVideoDuration(
      file,
      settings.format,
      t,
      metadata?.framerate,
      intent.signal,
      knownDurationMs,
      settings
    );
    if (!intent.isActive()) return;
    const needsConfirmation = durationValidation.warnings.some(
      (warning) => warning.requiresConfirmation
    );

    if (needsConfirmation) {
      await new Promise<void>((resolve) => {
        let settled = false;
        const settle = () => {
          if (settled) return;
          settled = true;
          intent.signal.removeEventListener('abort', settle);
          resolve();
        };
        intent.signal.addEventListener('abort', settle, { once: true });
        showConfirmation(
          durationValidation.warnings,
          () => {
            if (!intent.isActive()) {
              settle();
              return;
            }
            void performConversion(
              file,
              settings,
              metadata,
              runtime,
              t,
              intent,
              durationValidation.duration,
              convertTabGif
            )
              .catch((error) => {
                logger.error('conversion', 'Post-confirmation conversion failed', {
                  error: getErrorMessage(error),
                });
                batch(() => {
                  setConversionStatusMessage('');
                  runtime.resetRuntimeState();
                  const context = classifyConversionError(
                    getErrorMessage(error) || t('error.conversionFailed'),
                    videoMetadata(),
                    settings,
                    t,
                    findKnownConversionFailure(error)?.code
                  );
                  setErrorMessage(context.originalError);
                  setErrorContext(context);
                  transitionToState('error');
                });
                focusPrimaryErrorAction();
              })
              .finally(settle);
          },
          () => {
            logger.info('conversion', 'User cancelled conversion after duration warning');
            settle();
          }
        );
        if (intent.signal.aborted) settle();
      });
      return;
    }

    await performConversion(
      file,
      settings,
      metadata,
      runtime,
      t,
      intent,
      durationValidation.duration,
      convertTabGif
    );
  } catch (validationError) {
    if (!intent.isActive() || isCancellationError(validationError)) return;
    logger.warn('conversion', 'Duration validation failed, proceeding anyway', {
      error: getErrorMessage(validationError),
    });
    await performConversion(file, settings, metadata, runtime, t, intent, undefined, convertTabGif);
  } finally {
    finishConversionRun(runtime, intent);
  }
}

async function performConversion(
  file: File,
  settings: ConversionSettings,
  metadata: VideoMetadata | null,
  runtime: ConversionRuntimeController,
  t: TFunction,
  intent: ConversionIntent,
  videoDurationMs?: number,
  convertTabGif?: ConvertTabGif,
  singleWebpTask = false
): Promise<void> {
  const { isActive, runId, signal } = intent;

  try {
    batch(() => {
      transitionToState('converting');
      setConversionOutputSizeWarning(false);
      setConversionStatusMessage('');
      setConversionResults([]);
    });
    const startTimeMs = performance.now();
    runtime.prepareForNewConversion(startTimeMs);
    setErrorContext(null);

    logger.info('conversion', 'UI conversion started', {
      runId,
      fileName: file.name,
      fileSizeBytes: file.size,
      format: settings.format,
      quality: settings.quality,
      scale: settings.scale,
      durationMs: videoDurationMs,
    });
    logger.info('conversion', '▶ Conversion handler: use-perform-conversion.ts → pipeline', {
      format: settings.format,
      quality: settings.quality,
      scale: settings.scale,
    });

    runtime.startMemoryMonitoring();

    const memoryPressure = runMemoryCheck(metadata, settings);

    if (signal.aborted) {
      throw new DOMException('Cancelled', 'AbortError');
    }

    const progressCallback = createProgressCallback(isActive, runtime, t);
    const { serializedConfig, serializedOptions } = serializeConversionInputs(
      metadata,
      memoryPressure?.ratio,
      settings,
      memoryPressure?.targetFps
    );
    const sourceDimensions = serializedConfig
      ? resolveConversionDimensions(serializedConfig, serializedOptions)
      : null;
    if (!sourceDimensions) {
      throw new Error('Unable to determine video dimensions');
    }
    const outputDimensions = {
      width: Math.max(1, Math.floor(sourceDimensions.width * serializedOptions.scale)),
      height: Math.max(1, Math.floor(sourceDimensions.height * serializedOptions.scale)),
    };

    if (convertTabGif && serializedOptions.format === 'gif') {
      if (!serializedConfig) throw new Error('Video decoder configuration unavailable');
      await convertTabGif(
        file,
        serializedConfig,
        serializedOptions,
        progressCallback,
        signal,
        metadata?.duration,
        metadata?.framerate
      );
      if (isActive()) {
        batch(() => {
          runtime.resetRuntimeState();
          setConversionStatusMessage('');
          transitionToState('done');
        });
      }
      return;
    }

    const output = await executePipeline(
      serializedConfig,
      serializedOptions,
      progressCallback,
      signal,
      file,
      metadata?.duration,
      metadata?.framerate,
      singleWebpTask
    );

    const blob = await validateOutputBlob(output, settings);
    signal.throwIfAborted();
    await handleResult(blob, file, settings, outputDimensions, runtime, startTimeMs, isActive);
    if (isActive()) focusDownloadButton();
  } catch (error) {
    await handleConversionError(error, isActive, runtime, t, settings, Boolean(convertTabGif));
  }
}

// ─── Private Step Functions ────────────────────────────────────────────

function runMemoryCheck(
  metadata: VideoMetadata | null,
  settings: ConversionSettings
): { ratio?: number | undefined; targetFps?: number | undefined } | undefined {
  const plan = buildConversionMemoryPlan(metadata, settings);
  if (!plan) return undefined;

  const memCheck = checkMemoryForConversion(
    plan.width,
    plan.height,
    plan.estimatedFrames,
    plan.format
  );
  logger.info('conversion', 'Pre-conversion memory check', {
    level: memCheck.level,
    estimatedMB: memCheck.estimatedMB,
    availableMB: memCheck.availableMB,
    width: plan.width,
    height: plan.height,
    estFrames: plan.estimatedFrames,
  });

  const manualFps = getManualFps(settings);
  if (manualFps !== undefined) {
    if (memCheck.level === 'critical' && manualFps > MEMORY_PRESSURE_TARGET_FPS) {
      logger.warn('conversion', 'Restricting manual cadence due to memory pressure', {
        manualFps,
        targetFps: MEMORY_PRESSURE_TARGET_FPS,
      });
      return { targetFps: MEMORY_PRESSURE_TARGET_FPS };
    }
    return undefined;
  }

  // Preserve the existing high/full cadence policy for Auto.
  if (settings.quality !== 'high' || settings.scale !== 1) return undefined;
  const memoryPressureCadenceRatio = resolveMemoryPressureDecimation(plan, memCheck.level);
  if (memoryPressureCadenceRatio !== undefined) {
    logger.warn('conversion', 'Restricting presentation cadence due to memory pressure', {
      memoryPressureCadenceRatio,
      estimatedMB: memCheck.estimatedMB,
      availableMB: memCheck.availableMB,
    });
  }

  return { ratio: memoryPressureCadenceRatio };
}

function createProgressCallback(
  isActive: () => boolean,
  runtime: ConversionRuntimeController,
  t: TFunction
): ProgressCallback {
  return (progress) => {
    if (!isActive()) return;
    batch(() => {
      if (progress.outputSizeWarning !== undefined)
        setConversionOutputSizeWarning(progress.outputSizeWarning);
      runtime.updateProgress(progress.progress, progress.phase, progress.outputFrames);
      runtime.updateMemoryUsage(progress.memoryMB);
      if (progress.currentFrame != null) setCurrentFrame(progress.currentFrame);
      if (progress.totalFrames != null) setTotalFrames(progress.totalFrames);
      runtime.updateStatus(formatConversionProgressStatus(progress, t));
    });
  };
}

const PROGRESS_PHASE_LABEL_KEYS = {
  demuxing: 'progress.preparing',
  decoding: 'progress.decoding',
  encoding: 'progress.encoding',
  assembling: 'progress.finalizing',
} as const satisfies Record<ProgressPhase, TranslationKey>;

export function formatConversionProgressStatus(
  progress: Pick<ConversionProgress, 'phase' | 'currentFrame' | 'totalFrames' | 'fps'>,
  t: TFunction
): string {
  const phase = t(PROGRESS_PHASE_LABEL_KEYS[progress.phase]);
  if (
    progress.currentFrame == null ||
    progress.totalFrames == null ||
    progress.currentFrame <= 0 ||
    progress.totalFrames <= 0
  ) {
    return phase;
  }

  const frame = t('progress.frameCounter', {
    current: progress.currentFrame,
    total: progress.totalFrames,
  });
  if (progress.fps > 0) {
    return t('progress.statusFrameFps', { frame, phase, fps: progress.fps });
  }
  return t('progress.statusFrame', { frame, phase });
}

async function executePipeline(
  serializedConfig: SerializedDecoderConfig | null,
  serializedOptions: SerializedConversionOptions,
  progressCallback: ProgressCallback,
  signal: AbortSignal,
  file: File,
  duration?: number,
  framerate?: number,
  singleWebpTask = false
): Promise<ArrayBuffer | Blob> {
  if (!serializedConfig) {
    throw new Error('Unable to extract VideoDecoderConfig — cannot run conversion pipeline');
  }

  // Main selects parallel or serial Canvas WebP, or conversion-owned VP8
  // when the Canvas capability probe fails.
  const isWebP = serializedOptions.format === 'webp';
  if (isWebP) {
    const { runConversionPipeline } = await import('@services/conversion-pipeline');
    const request = buildConversionRequest(
      undefined,
      serializedOptions,
      WORKER_MAX_MEMORY_MB,
      file,
      file.name,
      serializedConfig,
      duration,
      framerate
    );
    return runConversionPipeline(
      { ...request, parallelWebpOutput: 'blob', singleWebpTask },
      progressCallback,
      signal
    );
  }

  return runPipelineWithFallback(
    file,
    serializedConfig,
    serializedOptions,
    progressCallback,
    signal,
    undefined,
    duration,
    framerate
  );
}

async function validateOutputBlob(
  output: ArrayBuffer | Blob,
  settings: ConversionSettings
): Promise<Blob> {
  const length = output instanceof Blob ? output.size : output.byteLength;
  if (length === 0) {
    throw new Error('Conversion produced an empty output file');
  }

  const prefixLength = Math.min(length, 16);
  const header =
    output instanceof Blob
      ? new Uint8Array(await output.slice(0, prefixLength).arrayBuffer())
      : new Uint8Array(output, 0, prefixLength);
  if (!validateOutput(header, settings.format)) {
    throw new Error(`Conversion produced an invalid output header for ${settings.format}`);
  }

  const mimeType = settings.format === 'gif' ? 'image/gif' : 'image/webp';
  if (output instanceof Blob) {
    if (output.type !== mimeType) throw new Error('Conversion produced an invalid MIME type');
    return output;
  }
  return new Blob([output], { type: mimeType });
}

async function handleResult(
  blob: Blob,
  file: File,
  settings: ConversionSettings,
  outputDimensions: { width: number; height: number },
  runtime: ConversionRuntimeController,
  startTimeMs: number,
  isActive: () => boolean
): Promise<void> {
  // Guard against stale results from superseded conversion runs.
  // If a new file was selected or conversion cancelled while the pipeline
  // was running, the result belongs to an old run and must be discarded.
  if (!isActive()) {
    logger.warn('conversion', 'handleResult called for stale run — discarding result', {
      outputSize: blob.size,
      format: settings.format,
    });
    return;
  }
  runtime.stopMemoryMonitoring();

  const duration = Math.max(0, performance.now() - startTimeMs);
  const durationSeconds = Math.max(0, duration / 1000);
  const memMB = getMemoryUsageMB();
  logger.info('conversion', 'Conversion complete', {
    format: settings.format,
    quality: settings.quality,
    scale: settings.scale,
    duration: `${durationSeconds.toFixed(2)}s`,
    outputSize: blob.size,
    outputSizeFormatted: formatBytes(blob.size),
    outputSizePercent: `${((blob.size / file.size) * 100).toFixed(1)}%`,
    memoryMB: memMB ?? 'N/A',
  });

  const resultId = createId();
  const newResult: ConversionResult = {
    id: resultId,
    outputBlob: blob,
    originalName: file.name,
    originalSize: file.size,
    outputWidth: outputDimensions.width,
    outputHeight: outputDimensions.height,
    createdAt: performance.now(),
    settings,
    conversionDurationSeconds: durationSeconds,
  };

  // Separate result rendering from pipeline completion to avoid a synchronous
  // ResultPreview URL/render cascade. Keep the run owned until this settles.
  await Promise.resolve();
  if (!isActive()) return;

  batch(() => {
    setConversionResults([newResult]);
    transitionToState('done');
    setConversionStatusMessage('');
    runtime.resetRuntimeState();
    // Input buffer was already released after pipeline completion
    // in performConversion — no need to clear again.
  });
}

async function handleConversionError(
  error: unknown,
  isActive: () => boolean,
  runtime: ConversionRuntimeController,
  t: TFunction,
  settings: ConversionSettings,
  tabGif: boolean
): Promise<void> {
  if (!isActive()) return;

  try {
    runtime.stopMemoryMonitoring();
  } catch (timerError) {
    logger.warn('conversion', 'Error clearing memory timer', {
      error: getErrorMessage(timerError),
    });
  }

  const errorMessage_ = getErrorMessage(error) || t('error.conversionFailed');
  const knownFailure = findKnownConversionFailure(error);
  if (knownFailure === undefined && isCancellationError(error)) {
    // The intent's finally owns the terminal transition after teardown settles.
    runtime.stopMemoryMonitoring();
    return;
  }

  const context = classifyConversionError(
    errorMessage_,
    videoMetadata(),
    settings,
    t,
    knownFailure?.code
  );
  context.originalError = errorMessage_;
  if (error instanceof WebpParallelMemoryLimitError) {
    context.recovery = 'singleWebpTask';
    delete context.suggestion;
  } else if (context.code === 'OUTPUT_BYTE_LIMIT' && settings.format === 'gif' && !tabGif) {
    context.type = 'gifOutputSize';
  }
  if (knownFailure?.retryPhase) {
    context.recovery = 'retry';
    context.phase = knownFailure.retryPhase;
    delete context.suggestion;
  }

  logger.error('conversion', 'Conversion failed', {
    error: errorMessage_,
    settings,
    errorType: context.type,
    errorCode: context.code,
  });

  batch(() => {
    setConversionStatusMessage('');
    runtime.resetRuntimeState();
    setErrorMessage(context.originalError);
    setErrorContext(context);
    transitionToState('error');
  });

  focusPrimaryErrorAction();
}

export function handleCancelConversion(runtime: ConversionRuntimeController): void {
  logger.info('conversion', 'User cancelled conversion', {
    appState: appState(),
  });
  // Abort preparation or the active pipeline and invalidate its ownership token.
  runtime.abortConversionIntent();

  setAppState('cancelling');
}

export function handleCancelAnalysis(runtime: ConversionRuntimeController): void {
  clearOwnedInputSelection();
  // Invalidate any in-flight conversions so queued microtasks from
  // this analysis can't override a newly started file selection.
  runtime.invalidateActiveConversions();

  batch(() => {
    setAppState('cancelling');
  });

  // The analysis run's finally clears its file and returns to idle after
  // metadata extraction has released its resources.
}

export function handleReset(runtime: ConversionRuntimeController): void {
  clearOwnedInputSelection();
  runtime.invalidateActiveConversions();
  runtime.resetRuntimeState();
  setErrorMessage(null);
  setErrorContext(null);

  setInputFile(null);

  setVideoPreviewUrl(null);

  batch(() => {
    setVideoMetadata(null);
    // Output choices survive a file change. The new file starts untrimmed.
    // Only file-related state is cleared here.
    setAppState('idle');
  });
}

export function handleRetry(
  runtime: ConversionRuntimeController,
  t: TFunction,
  convertTabGif?: ConvertTabGif
): void {
  const file = inputFile();
  if (file && appState() === 'error') {
    // Clear previous results immediately to avoid flash of stale content
    setConversionResults([]);
    // If we already have valid video metadata (e.g., from a previous
    // file-selection phase), skip re-extracting it and go straight to
    // conversion. This avoids redundant buffer reads + decoder config
    // extraction when only the conversion itself failed.
    const metadata = videoMetadata();
    if (metadata?.config) {
      const settings = conversionSettings();
      const intent = runtime.beginConversionIntent();
      if (!intent) return;
      const singleWebpTask =
        settings.format === 'webp' && errorContext()?.recovery === 'singleWebpTask';
      void performConversion(
        file,
        settings,
        metadata,
        runtime,
        t,
        intent,
        undefined,
        convertTabGif,
        singleWebpTask
      )
        .catch((error) =>
          logger.error('conversion', 'Retry conversion failed', { error: getErrorMessage(error) })
        )
        .finally(() => finishConversionRun(runtime, intent));
    } else {
      void handleFileSelected(file, runtime, t).catch((error) =>
        logger.error('conversion', 'Retry file selection failed', { error: getErrorMessage(error) })
      );
    }
  } else {
    handleReset(runtime);
  }
}

export function handleDismissError(): void {
  logger.info('general', 'User dismissed error message');
  batch(() => {
    setErrorMessage(null);
    setErrorContext(null);

    setVideoPreviewUrl(null);
    setInputFile(null);
    setVideoMetadata(null);

    setAppState('idle');
  });
}
