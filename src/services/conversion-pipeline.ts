// SPDX-License-Identifier: MIT
// Copyright (c) 2025-2026 PiesP

/**
 * Conversion Pipeline (Main Thread)
 *
 * demux → decode → encode, all on main thread.
 *
 * Optimizations:
 * 1. GIF streaming: decode→encode interleaved (no frame array accumulation)
 * 2. Dynamic decimation: adjusts frame skip ratio based on real-time memory
 * 3. Buffer pooling: reuses Uint8Array allocations across frames
 * 4. Profiling: per-phase timing, memory, and throughput measurement
 * 5. Diagnostics: an invocation-local profiler retains only its completed report
 */

import type {
  ConversionRequest,
  ContainerVideoDecoderConfig,
  ProgressCallback,
} from '@t/conversion-types';
import {
  BYTES_PER_MB,
  DEFAULT_FPS,
  DEMUX_MEMORY_BUDGET_BYTES,
  FRAME_PIPELINE_MEMORY_BUDGET_BYTES,
  MEMORY_CRITICAL_RATIO,
  PROGRESS_PHASE,
  PROGRESS_PHASE_RANGES,
  PROGRESS_THROTTLE_MS,
  WEBP_QUALITY_PERCENT,
  WORKER_MAX_MEMORY_MB,
  WORKER_MIN_MEMORY_MB,
} from '@utils/constants';
import { scheduleTask } from '@utils/dom-utils';
import { logger } from '@utils/logger';
import { getMemoryUsageMB } from '@utils/memory-monitor';
import { resolvePlayCount } from '@utils/playback-count';
import { createThrottledProgress } from '@utils/throttled-progress';

import { globalBufferPool } from './buffer-pool';
import { ConversionMemoryLimitError } from './conversion-memory-limit-error';
import {
  clearLastConversionProfileReport,
  setLastConversionProfileReport,
} from './conversion-profile-store';
import { buildEncodingProgress } from './conversion-progress';
import { decodeFrames } from './decoder-service';
import { demuxVideo } from './demuxer-service';
import { createDynamicDecimationController } from './dynamic-decimation-controller';
import {
  type EncoderFrameCounts,
  estimateCadenceFrames,
  resolveRequestedCadence,
} from './encoder-common';
import { calculateWebpWorkerCountForBudget, WebpFrameMemoryBudget } from './frame-memory';
import {
  clearCanvasCache,
  MOTION_SIGNATURE_PEAK_BYTES,
  resolveConversionDimensions,
} from './frame-utils';
import { encodeGif } from './gif-encoder-service';
import { compileGifScalarModule } from './gif-scalar-wasm';
import { encodeWebpOffscreen } from './offscreen-webp-encoder';
import { resolveOutputLimits, selectedDurationMs } from './output-limits';
import {
  discardOwnedVp8Module,
  getOwnedVp8ModuleBytes,
  waitForOwnedVp8Load,
} from './owned-vp8-module-state';
import { createStreamingWebpEncoder, type StreamingWebpEncoder } from './parallel-webp-encoder';
import { probeCanvasWebpCapability } from './webp-capability';
import { encodeWebpOwned } from './webp-encoder-service';
import {
  WebpFrameMemoryLimitError,
  WebpParallelMemoryLimitError,
} from './webp-parallel-memory-limit-error';
import { createWorkerPool, disposeWorkerPool, WebpWorkerPool } from './worker-pool';

/** Device/environment check — isolated to this module-level constant */
const isDev = import.meta.env.DEV;

function toOwnedArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return bytes.buffer;
  }
  return bytes.slice().buffer;
}

type PipelineRequest = ConversionRequest & {
  parallelWebpOutput?: 'blob';
  singleWebpTask?: boolean;
};

export function runConversionPipeline(
  request: PipelineRequest & { parallelWebpOutput?: undefined },
  onProgress: ProgressCallback,
  signal?: AbortSignal
): Promise<ArrayBuffer>;
export function runConversionPipeline(
  request: PipelineRequest,
  onProgress: ProgressCallback,
  signal?: AbortSignal
): Promise<ArrayBuffer | Blob>;
export async function runConversionPipeline(
  request: PipelineRequest,
  onProgress: ProgressCallback,
  signal?: AbortSignal
): Promise<ArrayBuffer | Blob> {
  const pipelineStart = performance.now();
  const format = request.format;
  resolvePlayCount(request.playCount);
  const previousLoad = waitForOwnedVp8Load(signal);
  if (previousLoad) await previousLoad;
  signal?.throwIfAborted();
  if (format === 'gif') discardOwnedVp8Module();
  const logCtx = {
    format,
    quality: request.quality,
    scale: request.scale,
    fileName: request.fileName,
    trimStart: request.trimStart,
    trimEnd: request.trimEnd,
    inputBytes: request.inputBlob?.size ?? request.inputBuffer?.byteLength ?? 0,
  };

  logger.performance('Pipeline started', logCtx);
  logger.info('conversion', `▶ Pipeline route: MAINTHREAD_${format.toUpperCase()}`, logCtx);

  clearLastConversionProfileReport();

  // Clear buffer pool from any previous conversion
  globalBufferPool.clear();

  // Initialize profiler — in DEV, dynamically import the real profiler
  // (tree-shaken from production bundles). In prod, use null.
  const profilerClass = isDev
    ? (await import('./conversion-profiler')).ConversionProfiler
    : undefined;
  const profiler: import('./conversion-profiler').ConversionProfiler | null = profilerClass
    ? new profilerClass()
    : null;

  return _runPipelineInner(request, onProgress, signal, pipelineStart, profiler);
}

/** Inner pipeline logic — demux → decode → encode with throttled progress cleanup */
async function _runPipelineInner(
  request: PipelineRequest,
  onProgress: ProgressCallback,
  signal: AbortSignal | undefined,
  pipelineStart: number,
  profiler: import('./conversion-profiler').ConversionProfiler | null
): Promise<ArrayBuffer | Blob> {
  const throttled = createThrottledProgress(onProgress, PROGRESS_THROTTLE_MS);
  const profileOperation = profiler?.recordOperation;
  const profileCopyPath = profiler?.recordCopyPath;

  // UI progress ranges. Decode and encode overlap in the streaming transcode
  // stage, so these weights are presentation estimates rather than profiler
  // attribution of exclusive wall-clock time.
  const { DEMUX_MAX, ENCODE_MAX } = PROGRESS_PHASE;
  const { DECODE_RANGE } = PROGRESS_PHASE_RANGES;
  let demuxSession: Awaited<ReturnType<typeof demuxVideo>> | undefined;
  let workerPool: WebpWorkerPool | null = null;
  let streamingWebpEncoder: StreamingWebpEncoder | null = null;
  let webpFrameMemoryBudget: WebpFrameMemoryBudget | null = null;
  let parallelWorkerCount = 0;
  const terminateWorkerPool = (): void => {
    disposeWorkerPool(workerPool);
    workerPool = null;
  };
  signal?.addEventListener('abort', terminateWorkerPool, { once: true });

  try {
    const outputLimits = resolveOutputLimits(request.format, request);
    // ── Throttled memory sampling (PERF-H1) ──
    // getMemoryUsageMB() reads performance.memory which is expensive.
    // Sample at most once per second instead of every progress callback.
    let lastMemSampleTime = 0;
    let lastMemMB: number | null = null;
    const sampleMemory = (): number | null => {
      const now = performance.now();
      if (now - lastMemSampleTime >= 1000) {
        lastMemSampleTime = now;
        lastMemMB = getMemoryUsageMB();
      }
      return lastMemMB;
    };
    const configuredMaxMemoryMB = Number.isFinite(request.maxMemoryMB)
      ? request.maxMemoryMB
      : WORKER_MAX_MEMORY_MB;
    const maxMemoryMB = Math.min(
      WORKER_MAX_MEMORY_MB,
      Math.max(WORKER_MIN_MEMORY_MB, configuredMaxMemoryMB)
    );
    const retainedInputBytes = request.inputBuffer?.byteLength ?? 0;
    // The selected-file master remains in the main realm alongside this job's
    // copy. Both are outside WASM capacity and the frame pool.
    const retainedIndexBytes = 2 * (request.indexSnapshot?.bytes.byteLength ?? 0);
    const sampleAccountedMemoryMB = (additionalBytes = 0): number =>
      Math.ceil(
        (retainedInputBytes +
          retainedIndexBytes +
          globalBufferPool.totalRetainedMemory +
          getOwnedVp8ModuleBytes() +
          additionalBytes) /
          BYTES_PER_MB
      );
    const decimationMemoryCheck = () => ({
      usagePercentage: Math.min(100, (sampleAccountedMemoryMB() / maxMemoryMB) * 100),
    });
    const assertMemoryBudget = (additionalBytes = 0): void => {
      const estimatedBytes =
        retainedInputBytes +
        retainedIndexBytes +
        globalBufferPool.totalRetainedMemory +
        getOwnedVp8ModuleBytes() +
        additionalBytes;
      const estimatedMB = Math.ceil(estimatedBytes / BYTES_PER_MB);
      if (estimatedMB >= maxMemoryMB * MEMORY_CRITICAL_RATIO) {
        throw new ConversionMemoryLimitError(
          `Main-thread memory estimate reached ${estimatedMB}MB of ${maxMemoryMB}MB limit`
        );
      }
    };

    // Drop cached VP8 source when it cannot coexist with this input and demux
    // reservation. Otherwise, keep it available for another software WebP job.
    if (
      getOwnedVp8ModuleBytes() > 0 &&
      sampleAccountedMemoryMB(Math.max(0, DEMUX_MEMORY_BUDGET_BYTES - retainedIndexBytes)) >=
        maxMemoryMB * MEMORY_CRITICAL_RATIO
    )
      discardOwnedVp8Module();

    // Overlap GIF WASM fetch/compile (no linear memory) or Canvas WebP probe with demuxing.
    const precompiledGifModule =
      request.format === 'gif' ? compileGifScalarModule(signal) : undefined;
    precompiledGifModule?.catch(() => undefined);
    const canvasWebpProbe =
      request.format === 'webp'
        ? probeCanvasWebpCapability(WEBP_QUALITY_PERCENT[request.quality] / 100)
        : undefined;
    canvasWebpProbe?.catch(() => undefined);

    const demuxSpan = profiler?.begin('demuxing');
    const demuxProgressThrottled = throttled.callback;
    const demuxResult = await scheduleTask(
      () =>
        demuxVideo(
          request,
          request.preComputedMetadata,
          (estimatedTotalFrames) => {
            if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
            demuxSpan?.update({ frames: estimatedTotalFrames });
            const memMB = sampleMemory();
            const elapsedMs = Math.round(performance.now() - pipelineStart);
            demuxProgressThrottled({
              phase: 'demuxing',
              progress: DEMUX_MAX,
              fps: 0,
              etaSeconds: null,
              memoryMB: memMB,
              currentFrame: estimatedTotalFrames,
              totalFrames: estimatedTotalFrames,
              elapsedMs,
            });
          },
          signal
        ),
      { priority: 'user-blocking' }
    );
    demuxSession = demuxResult;

    if (signal?.aborted) {
      logger.info('conversion', 'Conversion aborted after demux');
      throw new DOMException('Cancelled', 'AbortError');
    }

    const cfg = demuxResult.config as ContainerVideoDecoderConfig;
    const dims = resolveConversionDimensions({ ...cfg, rotation: demuxResult.rotation }, request);
    if (!dims) throw new Error('Unable to determine video dimensions');
    const { width: codedWidth, height: codedHeight } = dims;

    demuxSpan?.end({ frames: demuxResult.totalFrames });

    const demuxElapsedMs = performance.now() - pipelineStart;
    const demuxMemMB = sampleMemory();
    onProgress({
      phase: 'demuxing',
      progress: DEMUX_MAX,
      fps: 0,
      etaSeconds: null,
      memoryMB: demuxMemMB,
      currentFrame: demuxResult.totalFrames,
      totalFrames: demuxResult.totalFrames,
      elapsedMs: Math.round(demuxElapsedMs),
    });

    // ── Decode + Encode Phase (10~90%) ──
    let output: ArrayBuffer | Blob | undefined;
    let encodeResult: { outputBytes: number } | null = null;

    // Track frame times for FPS calculation
    // The decoder reports bounded native counts independently of frame selection;
    // compute rate from observed count advancement over the elapsed interval.
    const fpsTracker = { current: 0, lastTime: performance.now(), lastFrame: 0 };

    // estimatedOutputFrames is computed after decimationRatio is determined
    let estimatedOutputFrames = 1;
    let observedCounts: EncoderFrameCounts = { decodedFrames: 0, encodedFrames: 0 };

    const decodeProgressCb = (frameIdx: number, _totalFrames: number) => {
      observedCounts.decodedFrames = Math.max(observedCounts.decodedFrames, frameIdx);
      transcodeSpan?.update({ decodedFrames: frameIdx });
      const now = performance.now();
      const deltaMs = now - fpsTracker.lastTime;
      const framesDelta = frameIdx - fpsTracker.lastFrame;
      // EWMA smoothing (α=0.3): smooths FPS transitions between decode↔encode phases.
      // Raw delta-based FPS jumps wildly when the phase changes because decode and
      // encode have fundamentally different throughput characteristics.
      const instantFps = deltaMs > 0 && framesDelta > 0 ? (framesDelta * 1000) / deltaMs : 0;
      fpsTracker.current =
        instantFps > 0 ? fpsTracker.current * 0.7 + instantFps * 0.3 : fpsTracker.current;
      fpsTracker.current = Math.round(fpsTracker.current * 10) / 10;
      fpsTracker.lastTime = now;
      fpsTracker.lastFrame = frameIdx;
      const decodePct =
        demuxResult.totalFrames > 0
          ? Math.round((frameIdx / demuxResult.totalFrames) * DECODE_RANGE)
          : 0;
      throttled.callback({
        phase: 'decoding',
        progress: DEMUX_MAX + Math.min(DECODE_RANGE, decodePct),
        fps: fpsTracker.current,
        etaSeconds:
          fpsTracker.current > 0 && demuxResult.totalFrames > frameIdx
            ? Math.ceil((demuxResult.totalFrames - frameIdx) / fpsTracker.current)
            : null,
        memoryMB: sampleMemory(),
        accountedMemoryMB: sampleAccountedMemoryMB(),
        currentFrame: frameIdx,
        decodedFrames: frameIdx,
        totalFrames: demuxResult.totalFrames,
        elapsedMs: Math.round(now - pipelineStart),
      });
    };

    const encodingFpsTracker = { current: 0, lastTime: performance.now(), lastFrame: 0 };
    let outputSizeWarning: boolean | undefined;
    const recordOutputSizeWarning = (warning: boolean): void => {
      outputSizeWarning = warning;
    };
    const reportEncodingProgress = (
      progressFrame: number,
      currentFrame: number,
      etaFrame: number | null
    ): void => {
      const now = performance.now();
      const elapsed = now - encodingFpsTracker.lastTime;
      const completed = currentFrame - encodingFpsTracker.lastFrame;
      if (elapsed > 0 && completed > 0) {
        const instantaneous = (completed * 1000) / elapsed;
        encodingFpsTracker.current =
          encodingFpsTracker.current === 0
            ? instantaneous
            : encodingFpsTracker.current * 0.7 + instantaneous * 0.3;
        encodingFpsTracker.lastTime = now;
        encodingFpsTracker.lastFrame = currentFrame;
      }
      observedCounts.encodedFrames = Math.max(observedCounts.encodedFrames, currentFrame);
      transcodeSpan?.update({ encodedFrames: currentFrame });
      throttled.callback(
        buildEncodingProgress({
          outputSizeWarning,
          progressFrame,
          currentFrame,
          etaFrame,
          totalFrames: estimatedOutputFrames,
          fps: Math.round(encodingFpsTracker.current * 10) / 10,
          memoryMB: sampleMemory(),
          accountedMemoryMB: sampleAccountedMemoryMB(),
          elapsedMs: Math.round(performance.now() - pipelineStart),
        })
      );
    };

    const createEncodeProgressCb = (): ProgressCallback => {
      let encodedFrames = 0;
      return (p) => {
        encodedFrames = p.currentFrame ?? encodedFrames;
        reportEncodingProgress(encodedFrames, p.currentFrame ?? 0, p.currentFrame ?? null);
      };
    };

    const transcodeSpan = profiler?.begin('transcoding');
    const recordCompletedFrameCounts = (counts: EncoderFrameCounts): void => {
      observedCounts = counts;
      transcodeSpan?.update(counts);
    };

    const sourceFps =
      Number.isFinite(demuxResult.framerate) && demuxResult.framerate > 0
        ? demuxResult.framerate
        : DEFAULT_FPS;

    if (request.format === 'gif') {
      profiler?.setEncoderRoute('gif-main');
      const gifCadence = resolveRequestedCadence(sourceFps, request);
      const gifDecimation = gifCadence.frameDecimation;
      estimatedOutputFrames = estimateCadenceFrames(
        demuxResult.totalFrames,
        selectedDurationMs(demuxResult),
        gifCadence
      );

      logger.info('conversion', '  ├─ Branch: GIF encoder (streaming decode→encode)', {
        codec: demuxResult.config.codec,
        codedWidth: demuxResult.config.codedWidth,
        codedHeight: demuxResult.config.codedHeight,
        totalFrames: demuxResult.totalFrames,
        sourceFps: Math.round(sourceFps),
        gifDecimation,
      });

      output = toOwnedArrayBuffer(
        await scheduleTask(
          () =>
            encodeGif(
              demuxResult,
              {
                width: codedWidth,
                height: codedHeight,
                quality: request.quality,
                scale: request.scale,
                ...gifCadence,
                smartFrameSkip: request.smartFrameSkip,
                playCount: request.playCount,
                decimationMemoryCheck,
                onEncodingComplete: recordCompletedFrameCounts,
                profileOperation,
                profileCopyPath,
                precompiledModule: precompiledGifModule,
                ...outputLimits,
                assertAdditionalMemoryBytes: assertMemoryBudget,
                onFrameDecoded: decodeProgressCb,
                onOutputSizeWarning: recordOutputSizeWarning,
                onFrameEncoded: (encodedFrameCount: number, _totalFrames: number) => {
                  reportEncodingProgress(encodedFrameCount, encodedFrameCount, encodedFrameCount);
                },
              },
              signal
            ),
          { priority: 'user-visible' }
        )
      );
      encodeResult = {
        outputBytes: output.byteLength,
      };
    } else {
      const webpCadence = resolveRequestedCadence(sourceFps, request);
      const webpDecimation = webpCadence.frameDecimation;
      estimatedOutputFrames = estimateCadenceFrames(
        demuxResult.totalFrames,
        selectedDurationMs(demuxResult),
        webpCadence
      );

      // Use the parallel Worker-based encoder when its complete resource model fits.
      // Selects main-thread OffscreenCanvas or conversion-owned VP8 software.
      // Size the pool against the shared source/task/canvas budget before any
      // Worker is created. A zero capacity selects the serial fallback below.
      const w = Math.max(1, Math.floor(codedWidth * request.scale));
      const h = Math.max(1, Math.floor(codedHeight * request.scale));
      const desiredWorkerCount = request.singleWebpTask
        ? 1
        : WebpWorkerPool.getOptimalWorkerCount(w, h);
      const memorySafeWorkerCount = calculateWebpWorkerCountForBudget({
        codedWidth: demuxResult.config.codedWidth ?? codedWidth,
        codedHeight: demuxResult.config.codedHeight ?? codedHeight,
        displayWidth: demuxResult.config.displayAspectWidth ?? codedWidth,
        displayHeight: demuxResult.config.displayAspectHeight ?? codedHeight,
        targetWidth: w,
        targetHeight: h,
        requestedWorkers: desiredWorkerCount,
        analysisBytes:
          request.smartFrameSkip && request.smartFrameSkip !== 'off'
            ? MOTION_SIGNATURE_PEAK_BYTES
            : 0,
      });
      const offscreenOk = await (canvasWebpProbe ??
        probeCanvasWebpCapability(WEBP_QUALITY_PERCENT[request.quality] / 100));
      if (offscreenOk) discardOwnedVp8Module();
      workerPool =
        offscreenOk && typeof Worker !== 'undefined' && memorySafeWorkerCount > 0
          ? createWorkerPool(memorySafeWorkerCount)
          : null;
      if (signal?.aborted) {
        terminateWorkerPool();
        signal.throwIfAborted();
      }
      const pool = workerPool;

      const useParallelEncoder =
        offscreenOk && typeof Worker !== 'undefined' && pool !== null && pool.activeWorkers > 0;

      if (useParallelEncoder) {
        profiler?.setEncoderRoute('webp-parallel-canvas');
        logger.info(
          'conversion',
          '  ├─ Branch: WebP encoder (parallel Worker pool + OffscreenCanvas)',
          {
            codec: demuxResult.config.codec,
            codedWidth: demuxResult.config.codedWidth,
            codedHeight: demuxResult.config.codedHeight,
            totalFrames: demuxResult.totalFrames,
            sourceFps: Math.round(sourceFps),
            webpDecimation,
          }
        );

        // Decode outside the encoding pool and stream frames directly to its Workers.
        const decimationController = createDynamicDecimationController(() => ({
          usagePercentage: Math.min(
            100,
            (frameMemoryBudget.presentationPressureBytes / FRAME_PIPELINE_MEMORY_BUDGET_BYTES) * 100
          ),
        }));

        parallelWorkerCount = pool.activeWorkers;
        const frameMemoryBudget = new WebpFrameMemoryBudget({
          codedWidth: demuxResult.config.codedWidth ?? codedWidth,
          codedHeight: demuxResult.config.codedHeight ?? codedHeight,
          displayWidth: demuxResult.config.displayAspectWidth ?? codedWidth,
          displayHeight: demuxResult.config.displayAspectHeight ?? codedHeight,
          targetWidth: w,
          targetHeight: h,
          workerCount: parallelWorkerCount,
          singleTarget: request.singleWebpTask === true,
        });
        webpFrameMemoryBudget = frameMemoryBudget;
        const streamingEncoder = createStreamingWebpEncoder(
          pool,
          w,
          h,
          request.quality,
          estimatedOutputFrames,
          (p) => {
            outputSizeWarning = p.outputSizeWarning;
            const currentFrame = p.currentFrame ?? 0;
            reportEncodingProgress(currentFrame, currentFrame, p.currentFrame ?? null);
          },
          outputLimits,
          signal,
          frameMemoryBudget,
          profileOperation,
          request.playCount,
          selectedDurationMs(demuxResult)
        );
        streamingWebpEncoder = streamingEncoder;

        // Original presentation boundaries preserve holds across dynamic skips.
        const decodeResult = await scheduleTask(
          () =>
            decodeFrames(
              demuxResult,
              {
                width: w,
                height: h,
                ...webpCadence,
                hwAccel: 'prefer-hardware',
                smartFrameSkip: request.smartFrameSkip,
                pixelFormat: 'rgba',
                profileOperation,
                profileCopyPath,
                stagedCopyLookahead: !request.singleWebpTask,
                frameMemoryBudget,
                processingFailureSignal: streamingEncoder.failureSignal,
                onFrameDecoded: decodeProgressCb,
                ...((request.smartFrameSkip ?? 'off') === 'off' && typeof VideoFrame !== 'undefined'
                  ? {
                      onSelectedVideoFrame: async (
                        frame: VideoFrame,
                        _frameDurationMs: number,
                        frameNum: number,
                        memoryHandoff,
                        timing
                      ) => {
                        if (signal?.aborted) {
                          frame.close();
                          throw new DOMException('Cancelled', 'AbortError');
                        }
                        if (decimationController.shouldSkip(frameNum)) {
                          frame.close();
                          return;
                        }
                        await streamingEncoder.submitVideoFrame(
                          frame,
                          timing,
                          demuxResult.rotation ?? 0,
                          memoryHandoff
                        );
                      },
                    }
                  : {}),
                onFrameAvailable: async (
                  rgbaData: Uint8Array,
                  _frameDurationMs: number,
                  frameNum: number,
                  memoryHandoff,
                  timing
                ) => {
                  if (signal?.aborted) {
                    globalBufferPool.release(rgbaData);
                    throw new DOMException('Cancelled', 'AbortError');
                  }
                  const shouldSkip = decimationController.shouldSkip(frameNum);
                  if (shouldSkip) {
                    globalBufferPool.release(rgbaData);
                    return;
                  }
                  await streamingEncoder.submit(rgbaData, timing, memoryHandoff);
                  // buffer ownership transferred to worker via postMessage — do NOT release
                },
              },
              signal
            ),
          { priority: 'user-blocking' }
        );
        observedCounts = {
          consumedChunks: decodeResult.consumedChunks,
          decodedFrames: decodeResult.decodedFrames,
          selectedFrames: decodeResult.selectedFrames,
          encodedFrames: observedCounts.encodedFrames,
        };
        transcodeSpan?.update(observedCounts);

        output = await scheduleTask(
          async () => {
            if (request.parallelWebpOutput === 'blob') {
              return await streamingEncoder.finishBlob(decodeResult.presentationEndUs);
            }
            return toOwnedArrayBuffer(
              await streamingEncoder.finish(decodeResult.presentationEndUs)
            );
          },
          { priority: 'user-visible' }
        );
        recordCompletedFrameCounts({
          ...observedCounts,
          encodedFrames: streamingEncoder.encodedFrames,
          emittedFrames: streamingEncoder.emittedFrames,
        });
        encodeResult = {
          outputBytes: output instanceof Blob ? output.size : output.byteLength,
        };
      } else if (offscreenOk) {
        profiler?.setEncoderRoute('webp-serial-canvas');
        logger.info(
          'conversion',
          '  ├─ Branch: WebP encoder (OffscreenCanvas convertToBlob + mux)',
          {
            codec: demuxResult.config.codec,
            codedWidth: demuxResult.config.codedWidth,
            codedHeight: demuxResult.config.codedHeight,
            totalFrames: demuxResult.totalFrames,
            sourceFps: Math.round(sourceFps),
            webpDecimation,
          }
        );

        const onEncodeProgress = createEncodeProgressCb();
        const encoded = await scheduleTask(
          () =>
            request.parallelWebpOutput === 'blob'
              ? encodeWebpOffscreen(
                  demuxResult,
                  {
                    width: codedWidth,
                    height: codedHeight,
                    quality: request.quality,
                    scale: request.scale,
                    ...webpCadence,
                    smartFrameSkip: request.smartFrameSkip,
                    playCount: request.playCount,
                    decimationMemoryCheck,
                    onEncodingComplete: recordCompletedFrameCounts,
                    profileOperation,
                    profileCopyPath,
                    ...outputLimits,
                    onOutputSizeWarning: recordOutputSizeWarning,
                    onFrameDecoded: decodeProgressCb,
                  },
                  onEncodeProgress,
                  signal,
                  'blob'
                )
              : encodeWebpOffscreen(
                  demuxResult,
                  {
                    width: codedWidth,
                    height: codedHeight,
                    quality: request.quality,
                    scale: request.scale,
                    ...webpCadence,
                    smartFrameSkip: request.smartFrameSkip,
                    playCount: request.playCount,
                    decimationMemoryCheck,
                    onEncodingComplete: recordCompletedFrameCounts,
                    profileOperation,
                    profileCopyPath,
                    ...outputLimits,
                    onOutputSizeWarning: recordOutputSizeWarning,
                    onFrameDecoded: decodeProgressCb,
                  },
                  onEncodeProgress,
                  signal
                ),
          { priority: 'user-visible' }
        );
        output = encoded instanceof Blob ? encoded : toOwnedArrayBuffer(encoded);
        encodeResult = {
          outputBytes: output instanceof Blob ? output.size : output.byteLength,
        };
      } else {
        profiler?.setEncoderRoute('webp-owned-vp8');
        logger.info('conversion', '  ├─ Branch: WebP encoder (owned VP8 + mux)', {
          codec: demuxResult.config.codec,
          codedWidth: demuxResult.config.codedWidth,
          codedHeight: demuxResult.config.codedHeight,
          totalFrames: demuxResult.totalFrames,
          sourceFps: Math.round(sourceFps),
          webpDecimation,
        });

        const onEncodeProgress = createEncodeProgressCb();
        const encoded = await scheduleTask(
          () =>
            request.parallelWebpOutput === 'blob'
              ? encodeWebpOwned(
                  demuxResult,
                  {
                    width: codedWidth,
                    height: codedHeight,
                    quality: request.quality,
                    scale: request.scale,
                    ...webpCadence,
                    smartFrameSkip: request.smartFrameSkip,
                    playCount: request.playCount,
                    decimationMemoryCheck,
                    assertOwnedVp8AdditionalMemoryBytes: assertMemoryBudget,
                    onEncodingComplete: recordCompletedFrameCounts,
                    profileOperation,
                    profileCopyPath,
                    ...outputLimits,
                    onOutputSizeWarning: recordOutputSizeWarning,
                    onFrameDecoded: decodeProgressCb,
                  },
                  onEncodeProgress,
                  signal,
                  'blob'
                )
              : encodeWebpOwned(
                  demuxResult,
                  {
                    width: codedWidth,
                    height: codedHeight,
                    quality: request.quality,
                    scale: request.scale,
                    ...webpCadence,
                    smartFrameSkip: request.smartFrameSkip,
                    playCount: request.playCount,
                    decimationMemoryCheck,
                    assertOwnedVp8AdditionalMemoryBytes: assertMemoryBudget,
                    onEncodingComplete: recordCompletedFrameCounts,
                    profileOperation,
                    profileCopyPath,
                    ...outputLimits,
                    onOutputSizeWarning: recordOutputSizeWarning,
                    onFrameDecoded: decodeProgressCb,
                  },
                  onEncodeProgress,
                  signal
                ),
          { priority: 'user-visible' }
        );
        output = encoded instanceof Blob ? encoded : toOwnedArrayBuffer(encoded);
        encodeResult = {
          outputBytes: output instanceof Blob ? output.size : output.byteLength,
        };
      }
    }

    if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');

    transcodeSpan?.end({
      ...observedCounts,
      outputBytes: encodeResult?.outputBytes ?? 0,
    });

    // ── Finalization bookkeeping (UI progress remains "assembling") ──
    const finalizationSpan = profiler?.begin('finalizing');

    // Clear buffer pool after conversion
    globalBufferPool.clear();

    const memMB = sampleMemory();
    const totalElapsedMs = Math.round(performance.now() - pipelineStart);
    // Call progress directly instead of scheduling a fire-and-forget task (L3 fix).
    throttled.callback({
      phase: 'assembling',
      progress: ENCODE_MAX,
      fps: 0,
      etaSeconds: 0,
      memoryMB: memMB,
      ...observedCounts,
      currentFrame: observedCounts.decodedFrames,
      totalFrames: observedCounts.decodedFrames,
      outputFrames: observedCounts.emittedFrames,
      elapsedMs: totalElapsedMs,
    });
    throttled.callback({
      phase: 'assembling',
      progress: 100,
      fps: 0,
      etaSeconds: 0,
      memoryMB: memMB,
      ...observedCounts,
      currentFrame: observedCounts.decodedFrames,
      totalFrames: observedCounts.decodedFrames,
      outputFrames: observedCounts.emittedFrames,
      elapsedMs: totalElapsedMs,
    });
    // Deliver the terminal state before cleanup cancels any trailing throttle timer.
    throttled.flush();

    finalizationSpan?.end();

    // ── Profile Report ──
    if (profiler) {
      const profileReport = profiler.finish();
      setLastConversionProfileReport(profileReport);
      scheduleTask(
        () => {
          const report = profileReport!;
          logger.performance('Pipeline profile', report);
          logger.info('conversion', `◀ Pipeline complete: ${report.summary}`, {
            format: request.format,
            quality: request.quality,
            scale: request.scale,
            totalFrames: demuxResult.totalFrames,
            outputBytes: encodeResult?.outputBytes ?? 0,
            duration: `${(totalElapsedMs / 1000).toFixed(1)}s`,
            peakMemoryMB: report.heapPeakMB,
            dominantStage: report.dominantStage,
            stageWallTimePct: report.stageWallTimePct,
          });
        },
        { priority: 'background' }
      );
    } else {
      logger.info('conversion', '◀ Pipeline complete', {
        format: request.format,
        quality: request.quality,
        scale: request.scale,
        totalFrames: demuxResult.totalFrames,
        outputBytes: encodeResult?.outputBytes ?? 0,
        duration: `${(totalElapsedMs / 1000).toFixed(1)}s`,
      });
    }

    return output!;
  } catch (error) {
    if (!signal?.aborted && parallelWorkerCount > 1 && error instanceof WebpFrameMemoryLimitError) {
      throw new WebpParallelMemoryLimitError(error);
    }
    throw error;
  } finally {
    signal?.removeEventListener('abort', terminateWorkerPool);
    demuxSession?.dispose?.();
    throttled.cleanup();
    terminateWorkerPool();
    streamingWebpEncoder?.dispose();
    webpFrameMemoryBudget?.dispose();
    clearCanvasCache();
    globalBufferPool.clear();
  }
}
