// SPDX-License-Identifier: MIT
// Copyright (c) 2025-2026 PiesP

/**
 * Common VideoDecoder pipeline for GIF and WebP encoders.
 *
 * Extracts RGB or opaque RGBA frames from demuxed video chunks using VideoDecoder,
 * with hardware acceleration support, frame decimation, and abort handling.
 *
 * Encoders receive selected frames in presentation order through awaited
 * callbacks. A CPU callback owns its pixel buffer. An eligible retained GIF
 * callback borrows the decoded VideoFrame until its direct or fallback read
 * finishes, and the decoder closes any source still held on return.
 *
 * Both encoders share the same demux output and frame extraction logic;
 * only the GIF and WebP encoding steps differ.
 *
 * Canonical source policy: [Code style](../../CONTRIBUTING.md#code-style).
 */

import { getErrorMessage } from '@piesp/browser-core/error';
import type { SmartFrameSkipMode } from '@t/conversion-types';
import {
  DECODED_FRAME_DIMENSION_LIMIT,
  DEFAULT_FPS,
  FPS_CLAMP_MAX,
  FRAME_PIPELINE_MEMORY_BUDGET_BYTES,
  MAX_DECODE_INPUT_CHUNKS,
  MAX_FRAME_PIXEL_COUNT,
  MIN_OUTPUT_FPS,
  STALL_DETECTION_TIMEOUT_MS,
} from '@utils/constants';
import { logger } from '@utils/logger';

import {
  ADAPTIVE_NOISE_SAMPLE_COUNT,
  type AdaptiveMotionClass,
  calculateAdaptiveDecimation,
  calculateAdaptiveNoiseFloor,
  classifyAdaptiveMotion,
  isSignificantMotionIncrease,
  shouldSkipAdaptiveFrame,
} from './adaptive-frame-skip';
import { globalBufferPool } from './buffer-pool';
import { DecoderInputPacketLimitError } from './conversion-limit-errors';
import { ConversionMemoryLimitError } from './conversion-memory-limit-error';
import type { ProfileCopyPathRecorder, ProfileOperationRecorder } from './conversion-profiler';
import { type DemuxResult, getEncodedChunkRetainedBytes } from './demuxer-service';
import {
  type CpuPixelFormat,
  calculateStagedFrameSourceCapacity,
  estimateActiveFrameBytes,
  estimateDecodedSourceFrameBytes,
  estimateRuntimeDecodedSourceFrameBytes,
  estimateSerialGifCanvasTargetBytes,
  type FrameMemoryHandoff,
  type FrameMemoryReservation,
  type WebpFrameMemoryBudget,
} from './frame-memory';
import {
  compareMotionSignatures,
  computeMotionSignature,
  copyFrameToPixels,
  createFrameProcessingContext,
  type FrameProcessingContext,
  getSkipThreshold,
  MOTION_SIGNATURE_PEAK_BYTES,
  type MotionSignature,
} from './frame-utils';
import { prepareMotionSimd, releaseMotionSimd } from './motion-simd';
import { OwnedVp8MemoryAdmissionError } from './owned-vp8-core';
import { createPresentationSampler, type PresentationInterval } from './presentation-timing';
import { WebpFrameMemoryLimitError } from './webp-parallel-memory-limit-error';

export type { PresentationInterval } from './presentation-timing';

function canReadGifFrame(frame: VideoFrame, width: number, height: number): boolean {
  if (
    frame.format !== 'I420' &&
    frame.format !== 'I422' &&
    frame.format !== 'I444' &&
    frame.format !== 'NV12'
  )
    return false;
  const rect = frame.visibleRect;
  if (
    !rect ||
    rect.x !== 0 ||
    rect.y !== 0 ||
    rect.width !== width ||
    rect.height !== height ||
    frame.displayWidth !== width ||
    frame.displayHeight !== height ||
    ('rotation' in frame && frame.rotation !== 0) ||
    ('flip' in frame && frame.flip)
  )
    return false;
  // Explicit color management on padded surfaces uses the existing Canvas path.
  if (frame.codedWidth === width && frame.codedHeight === height) return true;
  const space = frame.colorSpace;
  return (
    space.primaries == null &&
    space.matrix == null &&
    space.transfer == null &&
    space.fullRange === false
  );
}

export interface BorrowedGifFrame {
  frame: VideoFrame;
  readFallback(): Promise<Uint8Array>;
  release(): void;
}

type SourceTimestampObserver = (
  timestampUs: number,
  visibleStartUs: number,
  visibleEndUs: number
) => void;

export interface DecodeOptions {
  /** Observe distinct visible source timestamps before rebasing and sampling. */
  onSourceTimestamp?: SourceTimestampObserver;
  /** An awaited retained GIF reader can consume an unscaled selected native frame. */
  onSelectedGifFrame?: (
    source: BorrowedGifFrame,
    durationMs: number,
    frameNum: number,
    handoff: FrameMemoryHandoff | undefined,
    presentation: PresentationInterval
  ) => Promise<void>;
  /** An awaited consumer that takes direct ownership of a selected VideoFrame (e.g. parallel WebP Worker transfer). */
  onSelectedVideoFrame?: (
    frame: VideoFrame,
    durationMs: number,
    frameNum: number,
    handoff: FrameMemoryHandoff | undefined,
    presentation: PresentationInterval
  ) => Promise<void>;
  width: number;
  height: number;
  /** Source/target FPS ratio for presentation-time selection. */
  frameDecimation?: number | undefined;
  manualFps?: number | undefined;
  pressureTargetFps?: number | undefined;
  /** Explicit source-frame restriction, independent of presentation-time cadence. */
  minimumSourceFrameGap?: number | undefined;
  /** Additional time cadence applied only to frames admitted by normal selection. */
  pressureCadenceRatio?: number | undefined;
  /** CPU pixel layout delivered to onFrameAvailable. */
  pixelFormat?: CpuPixelFormat | undefined;
  /** Hardware acceleration policy */
  hwAccel?: ('prefer-hardware' | 'prefer-software') | undefined;
  /** Throttled visible-decoded count, with an exact final observation on success. */
  onFrameDecoded?: ((frameIndex: number, totalFrames: number) => void) | undefined;
  /** Development-only observer for operation wall time; operation totals can overlap. */
  profileOperation?: ProfileOperationRecorder | undefined;
  /** Development-only observer for the frame-copy strategy chosen for each frame. */
  profileCopyPath?: ProfileCopyPathRecorder | undefined;
  /**
   * CPU streaming consumer.
   * Invocation transfers ownership of pooled pixels; return them to the pool even
   * on failure. The decoder awaits a returned Promise before the next ordered
   * delivery. A consumer retaining work beyond that Promise must take the optional
   * memory handoff and release its reservation when that work finishes; untaken
   * reservations remain decoder-owned.
   */
  onFrameAvailable: (
    pixelData: Uint8Array,
    durationMs: number,
    frameNum: number,
    memoryHandoff: FrameMemoryHandoff | undefined,
    presentation: PresentationInterval
  ) => Promise<void> | void;
  /**
   * Smart frame skip mode — enables similarity-based frame deduplication.
   * When enabled, consecutive similar frames are skipped and their durations
   * are represented by the retained frames' presentation intervals.
   * @default 'off'
   */
  smartFrameSkip?: SmartFrameSkipMode | undefined;
  /**
   * Signals a downstream processing failure (for example, an asynchronous
   * encoder worker rejection) so decoding can stop before pulling more chunks.
   * The signal reason should be the original Error.
   */
  processingFailureSignal?: AbortSignal | undefined;
  /** Allow one ordered CPU pixel copy to overlap a slow downstream delivery. */
  stagedCopyLookahead?: boolean | undefined;
  /** Bypass createImageBitmap when scaling through OffscreenCanvas. */
  directCanvasScale?: boolean | undefined;
  /** Skip forcing alpha to 255 for consumers that ignore the alpha channel (e.g. GIF). */
  skipAlphaNormalization?: boolean | undefined;
  /** GIF admitted a serial half-scale decode and two bounded native source owners. */
  paddedGifSource?:
    | {
        bytes: number;
        maxCodedWidth: number;
        configuredAboveCap: boolean;
        wider?: { bytes: number; maxCodedWidth: number } | undefined;
        reserve: (bytes: number) => void;
      }
    | undefined;
  /** Shared WebP source/task/result reservation ledger for the parallel path. */
  frameMemoryBudget?: WebpFrameMemoryBudget | undefined;
  /** Optional precompiled GIF scalar WASM module reused for motion signatures. */
  gifPrecompiledModule?: Promise<WebAssembly.Module> | undefined;
  /** Testable lower ceiling; production callers cannot raise the hard packet-work limit. */
  maxInputChunks?: number | undefined;
}

export interface DecodeResult {
  totalInputFrames: number;
  /** Number of compressed packets fed to VideoDecoder. */
  consumedChunks: number;
  /** Number of visible decoded frames before selection. */
  decodedFrames: number;
  /** Number of frames delivered to the consumer. */
  selectedFrames: number;
  /** Visible native output frames discarded for an already seen timestamp. */
  duplicateTimestamps: number;
  /** End of the visible presentation interval, relative to its first frame. */
  presentationEndUs: number;
  /** Frames skipped by the fixed frame-decimation ratio. */
  skippedByDecimation: number;
  /** Frames skipped by similarity-based or adaptive smart frame skipping. */
  smartSkipped: number;
  /** Total source duration in milliseconds (from demux chunk durations) */
  sourceTotalMs: number;
}

/**
 * Decode demuxed video chunks into ordered CPU pixels.
 *
 * Pipeline:
 *   1. Configure VideoDecoder (hwAccel with software fallback)
 *   2. Pull chunks from DemuxResult only as decoder/output capacity becomes available
 *   3. Select presentation intervals; copy/filter pixels and retain holds
 *   4. Await the consumer in presentation order
 *   5. Drain created work and release decoder-owned resources before settling
 */
export async function decodeFrames(
  demux: DemuxResult,
  opts: DecodeOptions,
  signal?: AbortSignal
): Promise<DecodeResult> {
  // Keep a runtime check for JavaScript callers before allocating decoder resources.
  if (typeof opts.onFrameAvailable !== 'function') {
    throw new Error('Streaming decode requires an onFrameAvailable callback');
  }
  return decode(demux, opts, signal);
}

/** Observe visible source intervals without allocating or copying output pixels. */
export function decodeTimestamps(
  demux: DemuxResult,
  opts: Pick<DecodeOptions, 'width' | 'height' | 'maxInputChunks'> & {
    onSourceTimestamp: SourceTimestampObserver;
  },
  signal?: AbortSignal
): Promise<DecodeResult> {
  return decode(demux, opts, signal);
}

async function decode(
  demux: DemuxResult,
  opts: Omit<DecodeOptions, 'onFrameAvailable'> & {
    onFrameAvailable?: DecodeOptions['onFrameAvailable'];
  },
  signal?: AbortSignal
): Promise<DecodeResult> {
  const {
    width,
    height,
    frameDecimation = 1,
    manualFps,
    pressureTargetFps,
    minimumSourceFrameGap = 1,
    pressureCadenceRatio,
    pixelFormat = 'rgb',
    hwAccel = 'prefer-software',
    onFrameDecoded,
    profileOperation,
    profileCopyPath,
    onFrameAvailable,
    onSelectedGifFrame,
    onSelectedVideoFrame,
    smartFrameSkip: effectiveSmartSkip = 'off',
    processingFailureSignal,
    stagedCopyLookahead = false,
    directCanvasScale = false,
    skipAlphaNormalization = false,
    paddedGifSource,
    frameMemoryBudget,
    gifPrecompiledModule,
    maxInputChunks,
  } = opts;
  const requestedInputChunkLimit = maxInputChunks;
  const inputChunkLimit =
    typeof requestedInputChunkLimit === 'number' &&
    Number.isSafeInteger(requestedInputChunkLimit) &&
    requestedInputChunkLimit > 0
      ? Math.min(requestedInputChunkLimit, MAX_DECODE_INPUT_CHUNKS)
      : MAX_DECODE_INPUT_CHUNKS;

  // ── Smart frame skip state (must be before parallel decode block) ──
  const skipThreshold = getSkipThreshold(effectiveSmartSkip);
  const motionMemoryBytes = effectiveSmartSkip !== 'off' ? MOTION_SIGNATURE_PEAK_BYTES : 0;
  const pendingConversions = new Set<Promise<void>>();

  // Decoder output promises self-remove from the Set. Ordered delivery and bounded
  // staged copies share this lifecycle; chunk pulling waits for source/output capacity.

  // ── Smart frame skip state (continued) ──
  const isAdaptive = skipThreshold === -2;
  let motionSimdPrepared = false;
  const sourceFps =
    Number.isFinite(demux.framerate) && demux.framerate > 0
      ? Math.max(1, Math.min(demux.framerate, FPS_CLAMP_MAX))
      : DEFAULT_FPS;
  const fallbackFrameDurationMs = 1000 / sourceFps;
  let previousMotion: MotionSignature | null = null;
  let consecutiveSkipMs = 0; // bounded smart/adaptive hold since last retained frame
  let lastRetainedStartUs: number | null = null;

  // ── Source and output backpressure ──
  const hasConfiguredSourceDimensions =
    Number.isSafeInteger(demux.config.codedWidth) &&
    Number.isSafeInteger(demux.config.codedHeight) &&
    (demux.config.codedWidth ?? 0) > 0 &&
    (demux.config.codedHeight ?? 0) > 0;
  const configuredSourceWidth = hasConfiguredSourceDimensions
    ? (demux.config.codedWidth ?? width)
    : width;
  const configuredSourceHeight = hasConfiguredSourceDimensions
    ? (demux.config.codedHeight ?? height)
    : height;
  const configuredDisplayWidth =
    Number.isSafeInteger(demux.config.displayAspectWidth) &&
    (demux.config.displayAspectWidth ?? 0) > 0
      ? (demux.config.displayAspectWidth ?? configuredSourceWidth)
      : configuredSourceWidth;
  const configuredDisplayHeight =
    Number.isSafeInteger(demux.config.displayAspectHeight) &&
    (demux.config.displayAspectHeight ?? 0) > 0
      ? (demux.config.displayAspectHeight ?? configuredSourceHeight)
      : configuredSourceHeight;
  const configuredAboveCap = paddedGifSource?.configuredAboveCap ?? false;
  const FrameMemoryFailure =
    frameMemoryBudget && pixelFormat === 'rgba' ? WebpFrameMemoryLimitError : Error;
  // Restrict outstanding decode requests as well as app-owned frames. Native
  // decoder references may remain internal after a request leaves this queue.
  const queuedSourceHeadroomCount = configuredAboveCap ? 1 : 9;
  const maxPendingConversions = frameMemoryBudget
    ? frameMemoryBudget.calculatePendingSourceCapacity(
        estimateDecodedSourceFrameBytes(
          configuredSourceWidth,
          configuredSourceHeight,
          configuredDisplayWidth,
          configuredDisplayHeight
        ),
        10,
        motionMemoryBytes
      )
    : calculateStagedFrameSourceCapacity(
        configuredSourceWidth,
        configuredSourceHeight,
        configuredDisplayWidth,
        configuredDisplayHeight,
        width,
        height,
        10,
        1,
        pixelFormat,
        motionMemoryBytes
      );
  if (maxPendingConversions === 0) {
    throw new FrameMemoryFailure(
      'Decoded frame output memory limit exceeded (single frame exceeds byte budget)'
    );
  }
  const targetWorkingBytes =
    frameMemoryBudget?.targetTaskBytes ??
    (configuredAboveCap
      ? estimateSerialGifCanvasTargetBytes(width, height)
      : estimateActiveFrameBytes(width, height, pixelFormat));
  const configuredRuntimeSourceBytes = estimateRuntimeDecodedSourceFrameBytes(
    configuredSourceWidth,
    configuredSourceHeight,
    configuredDisplayWidth,
    configuredDisplayHeight,
    null
  );
  const queuedSourceHeadroomBytes = configuredRuntimeSourceBytes * queuedSourceHeadroomCount;
  const twoTargetSourceCapacity = calculateStagedFrameSourceCapacity(
    configuredSourceWidth,
    configuredSourceHeight,
    configuredDisplayWidth,
    configuredDisplayHeight,
    width,
    height,
    Number.MAX_SAFE_INTEGER,
    2,
    pixelFormat,
    motionMemoryBytes
  );
  let stagedLookaheadEnabled =
    !configuredAboveCap &&
    stagedCopyLookahead &&
    (frameMemoryBudget
      ? frameMemoryBudget.allowsTargetLookahead
      : twoTargetSourceCapacity >= queuedSourceHeadroomCount);
  let retainedSourceFrameBytes = 0;
  let paddedGifActive = configuredAboveCap;
  let activePaddedSource: { bytes: number; maxCodedWidth: number } | undefined = paddedGifSource;
  let activeStagedTargetSlots = 0;
  let stagedTargetGateClosed = false;
  const stagedTargetWaiters: Array<{
    slotLimit: 1 | 2;
    resolve: (acquired: boolean) => void;
  }> = [];
  const canAcquireStagedTarget = (slotLimit: 1 | 2): boolean =>
    !stagedTargetGateClosed &&
    activeStagedTargetSlots < slotLimit &&
    Math.max(
      retainedSourceFrameBytes,
      slotLimit === 2 && activeStagedTargetSlots === 1 ? queuedSourceHeadroomBytes : 0
    ) +
      (activeStagedTargetSlots + 1) * targetWorkingBytes <=
      FRAME_PIPELINE_MEMORY_BUDGET_BYTES - motionMemoryBytes;

  const drainStagedTargetWaiters = (): void => {
    while (stagedTargetWaiters.length > 0) {
      const waiter = stagedTargetWaiters[0];
      if (!waiter || !canAcquireStagedTarget(waiter.slotLimit)) return;
      stagedTargetWaiters.shift();
      activeStagedTargetSlots++;
      waiter.resolve(true);
    }
  };

  const acquireStagedTarget = async (slotLimit: 1 | 2): Promise<boolean> => {
    if (stagedTargetGateClosed) return false;
    if (canAcquireStagedTarget(slotLimit)) {
      activeStagedTargetSlots++;
      return true;
    }
    return await new Promise<boolean>((resolve) => {
      stagedTargetWaiters.push({ resolve, slotLimit });
    });
  };

  const releaseStagedTarget = (): void => {
    activeStagedTargetSlots = Math.max(0, activeStagedTargetSlots - 1);
    drainStagedTargetWaiters();
  };

  const closeStagedTargetGate = (): void => {
    stagedTargetGateClosed = true;
    for (const waiter of stagedTargetWaiters.splice(0)) waiter.resolve(false);
  };

  let decodeError: Error | null = null;
  let discardStagedOutputs = false;
  let firstConversionError: Error | null = null;
  let firstPipelineFailure: {
    error: Error;
    origin: 'cancellation' | 'decoder' | 'processing';
  } | null = null;
  let cancellationObserved = false;
  let conversionErrorCount = 0;
  const encodedChunkReservations = new Map<number, EncodedChunkReservation[]>();
  const encodedChunkBudgetBytes = demux.encodedChunkBudgetBytes;
  let retainedEncodedChunkBytes = 0;
  let outstandingEncodedChunks = 0;
  let usedMidstreamFlush = false;
  let maxSubmittedTimestampUs = Number.NEGATIVE_INFINITY;
  let inputFrameCount = 0;
  let inputChunkCount = 0;
  let keptFrameCount = 0;
  let presentationOriginUs: number | null = null;
  let presentationEndUs = 0;
  let duplicateTimestamps = 0;
  let lastNativeTimestampUs: number | null = null;
  let lastVisibleSourceStartUs: number | null = null;
  let trimEndReached = false;
  let wakeDecodeCapacityWait: (() => void) | null = null;
  let skippedByDecimation = 0;
  let smartSkippedCount = 0;
  interface PendingPresentationFrame {
    frame: VideoFrame;
    releaseReservation: () => void;
    duplicates: number;
    knownEndUs: number | null;
  }
  let pendingPresentationFrame: PendingPresentationFrame | null = null;
  const closePendingPresentationFrame = (): void => {
    const pending = pendingPresentationFrame;
    pendingPresentationFrame = null;
    if (!pending) return;
    try {
      pending.frame.close();
    } finally {
      pending.releaseReservation();
    }
  };
  // Noise floor estimation: collect frame diff stdDev from first N frames
  const noiseFloorSamples: number[] = [];
  let noiseFloor = 0; // will be set after sampling phase

  // ── Adaptive motion-classified decimation state ──
  // Running window of motion distances for scene analysis
  let adaptFrameCounter = 0;
  let lastAdaptiveKeptFrame = Number.NEGATIVE_INFINITY;
  const requestedDecimation =
    Number.isFinite(frameDecimation) && frameDecimation > 0 ? Math.max(1, frameDecimation) : 1;
  const requestedFrameFloor =
    Number.isSafeInteger(minimumSourceFrameGap) && minimumSourceFrameGap > 0
      ? minimumSourceFrameGap
      : 1;
  const selectFixedFrame = createPresentationSampler(
    sourceFps,
    requestedDecimation,
    requestedFrameFloor,
    manualFps
  );
  const selectPressureFrame =
    pressureTargetFps !== undefined
      ? createPresentationSampler(sourceFps, 1, 1, pressureTargetFps)
      : pressureCadenceRatio !== undefined &&
          Number.isFinite(pressureCadenceRatio) &&
          pressureCadenceRatio > 1
        ? createPresentationSampler(sourceFps, pressureCadenceRatio)
        : null;
  const canRunAdaptiveAnalysis = isAdaptive;
  const maxAdaptiveDecimation = Math.max(1, Math.floor(sourceFps / MIN_OUTPUT_FPS));
  let adaptLastMotionClass: AdaptiveMotionClass = 'normal';

  const normalizeFailure = (error: unknown): Error =>
    error instanceof Error || error instanceof DOMException
      ? error
      : new Error(getErrorMessage(error));

  const recordDecoderError = (error: unknown): void => {
    const normalized = normalizeFailure(error);
    decodeError ??= normalized;
    discardStagedOutputs = true;
    closeStagedTargetGate();
    frameMemoryBudget?.closeTargetGate(normalized);
    firstPipelineFailure ??= { error: normalized, origin: 'decoder' };
    wakeDecodeCapacityWait?.();
  };

  const recordCancellation = (): void => {
    cancellationObserved = true;
    discardStagedOutputs = true;
    closeStagedTargetGate();
    const cancellation = new DOMException('Cancelled', 'AbortError');
    frameMemoryBudget?.closeTargetGate(cancellation);
    firstPipelineFailure ??= {
      error: cancellation,
      origin: 'cancellation',
    };
    wakeDecodeCapacityWait?.();
  };

  const recordConversionError = (error: unknown): void => {
    conversionErrorCount++;
    const normalized = normalizeFailure(error);
    firstConversionError ??= normalized;
    closeStagedTargetGate();
    frameMemoryBudget?.closeTargetGate(normalized);
    firstPipelineFailure ??= { error: normalized, origin: 'processing' };
    wakeDecodeCapacityWait?.();
  };

  const hasProcessingFailure = (): boolean => {
    if (processingFailureSignal?.aborted && !firstConversionError) {
      recordConversionError(processingFailureSignal.reason);
    }
    return firstConversionError !== null;
  };

  let lastDecodedProgressCount = 0;
  let lastDecodedProgressTime = 0;
  const reportDecodedProgress = (count: number, terminal = false): void => {
    if (
      !onFrameDecoded ||
      signal?.aborted ||
      processingFailureSignal?.aborted ||
      firstPipelineFailure
    ) {
      return;
    }
    if (!terminal && count <= lastDecodedProgressCount) return;
    const now = performance.now();
    const advanced = count - lastDecodedProgressCount;
    // Time-based updates cover sparse decodes, while count advancement also
    // covers fast bursts. Both paths cap callbacks independently of selection.
    if (
      !terminal &&
      lastDecodedProgressCount > 0 &&
      advanced < 10 &&
      (advanced < 2 || now - lastDecodedProgressTime < 100)
    ) {
      return;
    }
    lastDecodedProgressCount = count;
    lastDecodedProgressTime = now;
    try {
      onFrameDecoded(count, demux.totalFrames);
    } catch (error) {
      recordConversionError(error);
    }
  };

  const handleProcessingFailure = (): void => {
    recordConversionError(processingFailureSignal?.reason);
  };
  const handleCancellation = (): void => {
    recordCancellation();
  };
  let motionMemoryReservation: FrameMemoryReservation | null = null;
  let decoder: VideoDecoder | null = null;
  let chunkStream: AsyncGenerator<EncodedVideoChunk> | null = null;
  let demuxDisposed = false;
  let failureListenersRemoved = false;
  const getLatchedFailureError = (): Error | null => {
    const pipelineFailure = firstPipelineFailure as {
      error: Error;
      origin: 'cancellation' | 'decoder' | 'processing';
    } | null;
    if (pipelineFailure?.origin === 'processing') {
      logger.error('decoders', 'Frame conversion errors detected', {
        errorCount: conversionErrorCount,
        firstError: pipelineFailure.error.message,
      });
      if (
        pipelineFailure.error instanceof OwnedVp8MemoryAdmissionError ||
        pipelineFailure.error instanceof ConversionMemoryLimitError
      )
        return pipelineFailure.error;
      return new Error(`Frame processing failed: ${pipelineFailure.error.message}`, {
        cause: pipelineFailure.error,
      });
    }
    return pipelineFailure?.error ?? null;
  };
  const cleanupDecoderLifecycle = async (primaryFailure: Error | null): Promise<Error | null> => {
    let cleanupFailure: Error | null = null;
    const captureCleanupFailure = (error: unknown): void => {
      cleanupFailure ??= normalizeFailure(error);
    };

    if (!failureListenersRemoved) {
      failureListenersRemoved = true;
      try {
        processingFailureSignal?.removeEventListener('abort', handleProcessingFailure);
      } catch (error) {
        captureCleanupFailure(error);
      }
      try {
        signal?.removeEventListener('abort', handleCancellation);
      } catch (error) {
        captureCleanupFailure(error);
      }
    }

    const activeChunkStream = chunkStream;
    chunkStream = null;
    if (activeChunkStream) {
      try {
        await activeChunkStream.return(undefined);
      } catch (error) {
        captureCleanupFailure(error);
      }
    }

    if (!demuxDisposed) {
      demuxDisposed = true;
      try {
        demux.dispose?.();
      } catch (error) {
        captureCleanupFailure(error);
      }
    }

    // Copies and consumer Promises settle before pending presentation frames and
    // motion reservations are released. Preserve the first failure through cleanup.
    await Promise.allSettled([...pendingConversions]);
    try {
      closePendingPresentationFrame();
    } catch (error) {
      captureCleanupFailure(error);
    }
    previousMotion = null;
    try {
      motionMemoryReservation?.release();
    } catch (error) {
      captureCleanupFailure(error);
    }
    motionMemoryReservation = null;

    const activeDecoder = decoder;
    decoder = null;
    if (activeDecoder) {
      try {
        if (activeDecoder.state !== 'closed') activeDecoder.close();
      } catch (error) {
        captureCleanupFailure(error);
      }
    }

    encodedChunkReservations.clear();
    retainedEncodedChunkBytes = 0;
    outstandingEncodedChunks = 0;
    if (motionSimdPrepared) {
      motionSimdPrepared = false;
      releaseMotionSimd();
    }
    return primaryFailure ?? cleanupFailure;
  };

  if (processingFailureSignal?.aborted) {
    handleProcessingFailure();
  } else {
    processingFailureSignal?.addEventListener('abort', handleProcessingFailure, { once: true });
  }
  if (signal?.aborted) {
    handleCancellation();
  } else {
    signal?.addEventListener('abort', handleCancellation, { once: true });
  }

  let activeConfig: VideoDecoderConfig;
  try {
    activeConfig = await resolveDecoderConfig(demux.config, hwAccel);
    if (
      demux.verifyStandaloneVp9Keys &&
      (configuredAboveCap ||
        queuedSourceHeadroomBytes + targetWorkingBytes + motionMemoryBytes >
          FRAME_PIPELINE_MEMORY_BUDGET_BYTES)
    ) {
      // A small decode queue can still deliver a burst of already submitted frames.
      const sourceSlotBytes = paddedGifSource?.configuredAboveCap
        ? paddedGifSource.bytes
        : configuredRuntimeSourceBytes;
      const fitsTwoSourceFrames =
        2 * sourceSlotBytes + targetWorkingBytes + motionMemoryBytes <=
        FRAME_PIPELINE_MEMORY_BUDGET_BYTES;
      const standalone =
        fitsTwoSourceFrames && (await demux.verifyStandaloneVp9Keys().catch(() => false));
      signal?.throwIfAborted();
      processingFailureSignal?.throwIfAborted();
      if (!standalone) {
        // Request earlier output when a native burst could exceed source-frame credit.
        const lowLatencyConfig = { ...activeConfig, optimizeForLatency: true };
        try {
          if ((await VideoDecoder.isConfigSupported(lowLatencyConfig)).supported) {
            activeConfig = lowLatencyConfig;
          }
        } catch {
          // The ordinary configuration has already passed the support check.
        }
      }
      signal?.throwIfAborted();
      processingFailureSignal?.throwIfAborted();
    }
  } catch (error) {
    recordDecoderError(error);
    const primaryFailure = getLatchedFailureError() ?? normalizeFailure(error);
    throw (await cleanupDecoderLifecycle(primaryFailure)) ?? primaryFailure;
  }

  // Create per-conversion frame processing context for the pixel-copy path cache.
  const frameCtx: FrameProcessingContext = createFrameProcessingContext();

  // Presentation decisions and encoder delivery remain ordered. WebP callers
  // may opt into one staged copy lookahead, bounded separately below.
  let orderedProcessingTail: Promise<void> = Promise.resolve();
  let stagedCopyTail: Promise<void> = Promise.resolve();

  logger.info('decoders', 'VideoDecoder configured', {
    codec: demux.config.codec,
    hwAccel: activeConfig.hardwareAcceleration,
    resolution: `${width}×${height}`,
    totalFrames: demux.totalFrames,
    frameDecimation,
    streaming: true,
  });

  interface EncodedChunkReservation {
    bytes: number;
    released: boolean;
    timestamp: number;
  }

  const releaseEncodedChunk = (reservation: EncodedChunkReservation): void => {
    if (reservation.released) return;
    reservation.released = true;
    outstandingEncodedChunks--;
    retainedEncodedChunkBytes = Math.max(0, retainedEncodedChunkBytes - reservation.bytes);

    const timestampReservations = encodedChunkReservations.get(reservation.timestamp);
    if (!timestampReservations) return;
    const index = timestampReservations.indexOf(reservation);
    if (index >= 0) timestampReservations.splice(index, 1);
    if (timestampReservations.length === 0) {
      encodedChunkReservations.delete(reservation.timestamp);
    }
  };

  const releaseEncodedChunkForOutput = (timestamp: number): void => {
    const timestampReservations = encodedChunkReservations.get(timestamp);
    let reservation = timestampReservations?.[0];
    if (timestampReservations && reservation) {
      // Duplicate presentation timestamps do not identify which encoded input produced
      // this output. Release only the smallest candidate so retained bytes never fall
      // below the worst-case amount still owned by the codec.
      for (const candidate of timestampReservations) {
        if (candidate.bytes < reservation.bytes) reservation = candidate;
      }
    }
    if (reservation) {
      releaseEncodedChunk(reservation);
      if (demux.setPacketReadGate) wakeDecodeCapacityWait?.();
    }
  };

  const isSafeExtent = (frameWidth: number, frameHeight: number): boolean =>
    Number.isSafeInteger(frameWidth) &&
    Number.isSafeInteger(frameHeight) &&
    frameWidth > 0 &&
    frameHeight > 0 &&
    frameWidth <= MAX_FRAME_PIXEL_COUNT / frameHeight;
  const hasSafeFrameDimensions = (
    frame: VideoFrame,
    paddedSource: { bytes: number; maxCodedWidth: number } | undefined
  ): boolean => {
    if (!configuredAboveCap) {
      if (!isSafeExtent(frame.displayWidth, frame.displayHeight)) return false;
      if (isSafeExtent(frame.codedWidth, frame.codedHeight)) return true;
    }
    if (!paddedSource) return false;
    const rect = frame.visibleRect;
    if (
      !Number.isSafeInteger(frame.codedWidth) ||
      frame.codedWidth < configuredSourceWidth ||
      frame.codedWidth > paddedSource.maxCodedWidth ||
      frame.displayWidth !== configuredSourceWidth ||
      frame.displayHeight !== configuredSourceHeight ||
      !rect ||
      rect.x !== 0 ||
      rect.y !== 0 ||
      rect.width !== configuredSourceWidth ||
      rect.height !== configuredSourceHeight ||
      ('rotation' in frame && frame.rotation !== 0) ||
      ('flip' in frame && frame.flip)
    ) {
      return false;
    }
    if (!configuredAboveCap) {
      return (
        frame.codedWidth > configuredSourceWidth && frame.codedHeight === configuredSourceHeight
      );
    }
    // Verify the actual coded size including native row padding, even when
    // allocationSize reports only the copyable visible planes.
    return (
      Number.isSafeInteger(frame.codedHeight) &&
      frame.codedHeight >= configuredSourceHeight &&
      frame.codedWidth <= paddedSource.bytes / frame.codedHeight &&
      estimateRuntimeDecodedSourceFrameBytes(
        frame.codedWidth,
        frame.codedHeight,
        frame.displayWidth,
        frame.displayHeight,
        null
      ) <= paddedSource.bytes
    );
  };

  const getSourceReservationBytes = (frame: VideoFrame): number => {
    let runtimeAllocationBytes: number | null = null;
    if (frame.format != null && typeof frame.allocationSize === 'function') {
      try {
        runtimeAllocationBytes = frame.allocationSize();
      } catch {
        // Unknown native layout uses the conservative 8-Bpp source floor.
      }
    }
    const sourceBytes = estimateRuntimeDecodedSourceFrameBytes(
      frame.codedWidth,
      frame.codedHeight,
      frame.displayWidth,
      frame.displayHeight,
      runtimeAllocationBytes
    );
    if (!paddedGifActive || !activePaddedSource) return sourceBytes;
    if (sourceBytes > activePaddedSource.bytes) {
      throw new Error('Decoded frame exceeds the padded GIF source byte reservation');
    }
    // Charge the full slot even when this frame's runtime layout is smaller.
    return activePaddedSource.bytes;
  };

  const retainPresentationFrame = (frame: VideoFrame, knownEndUs: number | null): void => {
    let releaseReservation: () => void;
    const sourceBytes = getSourceReservationBytes(frame);
    if (frameMemoryBudget) {
      const reservation = frameMemoryBudget.tryReserveSource(sourceBytes);
      if (!reservation) {
        throw new FrameMemoryFailure(
          'Unknown-duration frame lookbehind exceeds shared frame byte budget'
        );
      }
      releaseReservation = () => reservation.release();
    } else {
      if (
        retainedSourceFrameBytes +
          sourceBytes +
          Math.max(activeStagedTargetSlots, 1) * targetWorkingBytes >
        FRAME_PIPELINE_MEMORY_BUDGET_BYTES - motionMemoryBytes
      ) {
        throw new Error('Unknown-duration frame lookbehind exceeds source frame byte budget');
      }
      retainedSourceFrameBytes += sourceBytes;
      let released = false;
      releaseReservation = () => {
        if (released) return;
        released = true;
        retainedSourceFrameBytes -= sourceBytes;
        drainStagedTargetWaiters();
      };
    }
    pendingPresentationFrame = { frame, releaseReservation, duplicates: 0, knownEndUs };
  };

  const reserveEncodedChunk = (chunk: EncodedVideoChunk): EncodedChunkReservation => {
    const bytes = getEncodedChunkRetainedBytes(chunk);
    if (
      encodedChunkBudgetBytes !== undefined &&
      retainedEncodedChunkBytes + bytes > encodedChunkBudgetBytes
    ) {
      throw new Error(
        `Demux memory limit exceeded while queueing encoded packets (${encodedChunkBudgetBytes} byte budget)`
      );
    }

    const reservation: EncodedChunkReservation = {
      bytes,
      released: false,
      timestamp: chunk.timestamp,
    };
    const timestampReservations = encodedChunkReservations.get(chunk.timestamp);
    if (timestampReservations) {
      timestampReservations.push(reservation);
    } else {
      encodedChunkReservations.set(chunk.timestamp, [reservation]);
    }
    retainedEncodedChunkBytes += bytes;
    outstandingEncodedChunks++;
    return reservation;
  };

  const frameProcessor = {
    processDecodedFrame(frame: VideoFrame, sourceEndUs: number, deferredDuplicateCount = 0): void {
      try {
        if (cancellationObserved) {
          frame.close();
          return;
        }
        if (!hasSafeFrameDimensions(frame, activePaddedSource)) {
          recordDecoderError(new Error(DECODED_FRAME_DIMENSION_LIMIT));
          frame.close();
          return;
        }
        if (decodeError || hasProcessingFailure()) {
          frame.close();
          return;
        }
        if (!Number.isSafeInteger(frame.timestamp)) {
          recordDecoderError(new Error('Decoded frame has an invalid presentation timestamp'));
          frame.close();
          return;
        }
        const sourceStartUs = frame.timestamp;
        if (!Number.isSafeInteger(sourceEndUs) || sourceEndUs <= sourceStartUs) {
          recordDecoderError(
            new Error('Decoded frame presentation interval exceeds integer range')
          );
          frame.close();
          return;
        }
        const trimStartUs = Math.max(0, demux.trimStartUs ?? 0);
        const trimEndUs = demux.trimEndUs;
        const overlapStartUs = Math.max(sourceStartUs, trimStartUs);
        const overlapEndUs = Math.min(sourceEndUs, trimEndUs ?? Number.POSITIVE_INFINITY);
        const duplicate = lastVisibleSourceStartUs === sourceStartUs;
        if (!duplicate && trimEndUs !== undefined && sourceEndUs >= trimEndUs) {
          trimEndReached = true;
          wakeDecodeCapacityWait?.();
        }
        if (overlapEndUs <= overlapStartUs) {
          frame.close();
          return;
        }
        try {
          if (!duplicate) opts.onSourceTimestamp?.(sourceStartUs, overlapStartUs, overlapEndUs);
        } catch (error) {
          recordDecoderError(error);
          frame.close();
          return;
        }
        presentationOriginUs ??= overlapStartUs;
        const presentation: PresentationInterval = {
          startUs: overlapStartUs - presentationOriginUs,
          endUs: overlapEndUs - presentationOriginUs,
        };
        presentationEndUs = Math.max(presentationEndUs, presentation.endUs);
        const frameNum = inputFrameCount++;
        if (duplicate) {
          // Equal PTS has no representable hold. Keep the first visible frame
          // and count/close later native outputs before pixel admission.
          duplicateTimestamps++;
          frame.close();
          reportDecodedProgress(inputFrameCount);
          return;
        }
        inputFrameCount += deferredDuplicateCount;
        duplicateTimestamps += deferredDuplicateCount;
        lastVisibleSourceStartUs = sourceStartUs;
        reportDecodedProgress(inputFrameCount);
        if (firstPipelineFailure || signal?.aborted) {
          frame.close();
          return;
        }
        if (!onFrameAvailable) {
          // The timestamp-only consumer has all it needs. Close the native
          // frame before staging source reservations or copying CPU pixels.
          frame.close();
          keptFrameCount++;
          return;
        }
        const frameDuration = Math.max(1, Math.round((overlapEndUs - overlapStartUs) / 1000));

        // Select at source presentation boundaries, preserving fractional
        // source/target FPS ratios and never anticipating the next frame.
        const cadenceEligible =
          canRunAdaptiveAnalysis || selectFixedFrame(presentation.startUs, frameNum);
        if (!canRunAdaptiveAnalysis && !cadenceEligible) {
          frame.close();
          skippedByDecimation++;
          return;
        }
        // With no CPU smart selection, a pressure rejection can avoid a frame
        // copy. Otherwise wait until the normal smart/adaptive decision has
        // updated its independent history before applying the pressure filter.
        const pressureBeforeCopy = !canRunAdaptiveAnalysis && skipThreshold < 0;
        if (
          pressureBeforeCopy &&
          selectPressureFrame &&
          !selectPressureFrame(presentation.startUs, frameNum)
        ) {
          frame.close();
          skippedByDecimation++;
          return;
        }

        let sourceReservationBytes = 0;
        let sourceReservationActive = false;
        let sourceMemoryReservation: FrameMemoryReservation | null = null;
        try {
          sourceReservationBytes = getSourceReservationBytes(frame);
        } catch (error) {
          recordDecoderError(error);
          frame.close();
          return;
        }
        try {
          sourceMemoryReservation =
            frameMemoryBudget?.tryReserveSource(sourceReservationBytes) ?? null;
        } catch (error) {
          recordDecoderError(error);
          frame.close();
          return;
        }
        if (
          frameMemoryBudget
            ? sourceMemoryReservation === null
            : retainedSourceFrameBytes +
                sourceReservationBytes +
                Math.max(activeStagedTargetSlots, 1) * targetWorkingBytes >
              FRAME_PIPELINE_MEMORY_BUDGET_BYTES - motionMemoryBytes
        ) {
          const memoryLimitDescription = frameMemoryBudget
            ? 'shared frame byte budget'
            : `${Math.floor(
                (FRAME_PIPELINE_MEMORY_BUDGET_BYTES -
                  Math.max(activeStagedTargetSlots, 1) * targetWorkingBytes) /
                  sourceReservationBytes
              )} source frame limit`;
          recordDecoderError(
            new FrameMemoryFailure(
              `Decoded frame output memory limit exceeded (${memoryLimitDescription})`
            )
          );
          frame.close();
          return;
        }
        if (!frameMemoryBudget) retainedSourceFrameBytes += sourceReservationBytes;
        sourceReservationActive = true;

        const previousProcessing = orderedProcessingTail;
        let releaseProcessing!: () => void;
        orderedProcessingTail = new Promise<void>((resolve) => {
          releaseProcessing = resolve;
        });
        const previousStagedCopy = stagedCopyTail;
        const stagedTargetSlotLimit: 1 | 2 = stagedLookaheadEnabled ? 2 : 1;
        let resolveStagedCopy!: () => void;
        stagedCopyTail = new Promise<void>((resolve) => {
          resolveStagedCopy = resolve;
        });

        const conversion = (async () => {
          let pixelData: Uint8Array | null = null;
          let enteredOrderedProcessing = false;
          let sourceFrameClosed = false;
          let stagedTargetActive = false;
          let targetMemoryReservation: FrameMemoryReservation | null = null;
          let targetMemoryHandoff: FrameMemoryHandoff | undefined;
          let stagedCopyReleased = false;
          const releaseStagedCopy = (): void => {
            if (stagedCopyReleased) return;
            stagedCopyReleased = true;
            resolveStagedCopy();
          };
          const releaseSourceReservation = (): void => {
            if (!sourceReservationActive) return;
            sourceReservationActive = false;
            if (sourceMemoryReservation) {
              sourceMemoryReservation.release();
              sourceMemoryReservation = null;
            } else {
              retainedSourceFrameBytes = Math.max(
                0,
                retainedSourceFrameBytes - sourceReservationBytes
              );
              drainStagedTargetWaiters();
            }
          };
          const closeSourceFrame = (): void => {
            if (sourceFrameClosed) return;
            sourceFrameClosed = true;
            frame.close();
          };
          try {
            await previousStagedCopy;
            if (signal?.aborted || discardStagedOutputs || hasProcessingFailure()) return;
            if (frameMemoryBudget) {
              targetMemoryReservation = await frameMemoryBudget.acquireTarget();
              targetMemoryHandoff = frameMemoryBudget.createHandoff(targetMemoryReservation);
              stagedTargetActive = true;
            } else {
              stagedTargetActive = await acquireStagedTarget(stagedTargetSlotLimit);
            }
            if (
              !stagedTargetActive ||
              signal?.aborted ||
              discardStagedOutputs ||
              hasProcessingFailure()
            ) {
              return;
            }

            if (onSelectedVideoFrame && pressureBeforeCopy && !isAdaptive) {
              await previousProcessing;
              enteredOrderedProcessing = true;
              if (signal?.aborted || discardStagedOutputs || hasProcessingFailure()) return;
              keptFrameCount++;
              let delivery: Promise<void>;
              try {
                sourceFrameClosed = true;
                releaseSourceReservation();
                delivery = onSelectedVideoFrame(
                  frame,
                  frameDuration,
                  frameNum,
                  targetMemoryHandoff,
                  presentation
                );
              } finally {
                releaseStagedCopy();
              }
              await delivery;
              return;
            }

            if (
              onSelectedGifFrame &&
              pressureBeforeCopy &&
              !isAdaptive &&
              (demux.rotation ?? 0) === 0 &&
              frameCtx.copyPath !== 'canvas' &&
              canReadGifFrame(frame, width, height)
            ) {
              await previousProcessing;
              enteredOrderedProcessing = true;
              if (signal?.aborted || discardStagedOutputs || hasProcessingFailure()) return;
              keptFrameCount++;
              const input: BorrowedGifFrame = {
                frame,
                async readFallback() {
                  const start = profileOperation ? performance.now() : null;
                  let pixels: Uint8Array | undefined;
                  try {
                    pixels = await copyFrameToPixels(frame, width, height, frameCtx, 'rgba', 0, {
                      directCanvasScale,
                      skipAlphaNormalization,
                    });
                    return pixels;
                  } finally {
                    try {
                      if (start !== null)
                        profileOperation?.('pixelCopy', Math.max(0, performance.now() - start));
                      profileCopyPath?.(frameCtx.copyPath ?? 'unknown');
                    } catch (error) {
                      if (pixels) globalBufferPool.release(pixels);
                      throw error;
                    }
                  }
                },
                release() {
                  closeSourceFrame();
                  releaseSourceReservation();
                },
              };
              await onSelectedGifFrame(
                input,
                frameDuration,
                frameNum,
                targetMemoryHandoff,
                presentation
              );
              return;
            }

            const pixelCopyStart = profileOperation ? performance.now() : null;
            try {
              pixelData = await copyFrameToPixels(
                frame,
                width,
                height,
                frameCtx,
                pixelFormat,
                demux.rotation ?? 0,
                { directCanvasScale, skipAlphaNormalization }
              );
            } finally {
              if (pixelCopyStart !== null) {
                profileOperation?.('pixelCopy', Math.max(0, performance.now() - pixelCopyStart));
              }
              profileCopyPath?.(frameCtx.copyPath ?? 'unknown');
              closeSourceFrame();
              releaseSourceReservation();
            }
            await previousProcessing;
            enteredOrderedProcessing = true;
            if (signal?.aborted || discardStagedOutputs || hasProcessingFailure()) {
              const discardedPixels = pixelData;
              pixelData = null;
              globalBufferPool.release(discardedPixels);
              return;
            }

            const shouldMeasureMotion = skipThreshold >= 0 || isAdaptive;
            const motionFeatureStart =
              profileOperation && shouldMeasureMotion ? performance.now() : null;
            const signature = shouldMeasureMotion
              ? computeMotionSignature(pixelData, width, height, pixelFormat === 'rgba' ? 4 : 3)
              : null;
            if (motionFeatureStart !== null)
              profileOperation?.(
                'motionSignature',
                Math.max(0, performance.now() - motionFeatureStart)
              );
            const comparisonStart =
              profileOperation && shouldMeasureMotion ? performance.now() : null;
            const frameDistance =
              signature !== null && previousMotion !== null
                ? compareMotionSignatures(signature, previousMotion).distance
                : null;
            if (comparisonStart !== null && signature !== null && previousMotion !== null)
              profileOperation?.(
                'motionComparison',
                Math.max(0, performance.now() - comparisonStart)
              );
            if (motionFeatureStart !== null) {
              profileOperation?.(
                'motionFeatures',
                Math.max(0, performance.now() - motionFeatureStart)
              );
            }

            const motionDecisionStart =
              profileOperation && shouldMeasureMotion ? performance.now() : null;
            const recordMotionDecision = (): void => {
              if (motionDecisionStart !== null) {
                profileOperation?.(
                  'motionDecision',
                  Math.max(0, performance.now() - motionDecisionStart)
                );
              }
            };

            if (frameDistance !== null && noiseFloorSamples.length < ADAPTIVE_NOISE_SAMPLE_COUNT) {
              noiseFloorSamples.push(frameDistance);
              if (noiseFloorSamples.length === ADAPTIVE_NOISE_SAMPLE_COUNT) {
                noiseFloor = calculateAdaptiveNoiseFloor(noiseFloorSamples);
              }
            }

            // ── Smart frame skip: similarity-based deduplication ──
            if (skipThreshold >= 0 && signature !== null) {
              if (frameDistance !== null) {
                // Skip if similar AND consecutive skip time < 500ms
                // Use max of user threshold and noise-adapted floor
                const effectiveThreshold = Math.max(skipThreshold, noiseFloor);
                const elapsedSinceRetainedMs =
                  lastRetainedStartUs === null
                    ? 0
                    : (presentation.startUs - lastRetainedStartUs) / 1000;
                if (
                  frameDistance <= effectiveThreshold &&
                  Math.max(consecutiveSkipMs, elapsedSinceRetainedMs) < 500
                ) {
                  // Skip this frame: accumulate duration, release buffer, return
                  consecutiveSkipMs += frameDuration;
                  smartSkippedCount++;
                  const skippedPixels = pixelData;
                  pixelData = null;
                  globalBufferPool.release(skippedPixels);
                  recordMotionDecision();
                  return;
                }
              }

              previousMotion = signature;
              consecutiveSkipMs = 0;
              lastRetainedStartUs = presentation.startUs;
            }

            // ── Adaptive motion-classified decimation ──
            // Instead of fixed decimation, classify each frame's motion level
            // and apply variable decimation: static scenes get aggressive skip,
            // while fast motion uses only an explicitly requested source-frame gap.
            // Presentation-time cadence remains a separate admission check.
            // Uses bounded RGB tile statistics and a local-change safeguard.
            //
            // NOTE: The first frame is always classified as adaptLastMotionClass
            // (initially 'normal') because previousMotion is null until at least two frames
            // have been processed. This initial misclassification is expected and has
            // negligible impact — only one frame's decimation is affected.
            if (canRunAdaptiveAnalysis && signature !== null) {
              let motionClass: AdaptiveMotionClass = adaptLastMotionClass;

              if (frameDistance !== null) {
                // Classify motion level using noise-floor-adapted thresholds.
                // Lower-noise videos get tighter thresholds (more aggressive skip),
                // noisier videos get wider thresholds (conservative skip).
                motionClass = classifyAdaptiveMotion(frameDistance, noiseFloor);

                // Scene change detection: align the adaptive cadence so the new
                // scene remains visible, but never reset it before an explicit
                // source-frame gap allows another frame.
                if (
                  isSignificantMotionIncrease(motionClass, adaptLastMotionClass) &&
                  frameNum - lastAdaptiveKeptFrame >= requestedFrameFloor
                ) {
                  adaptFrameCounter = 0; // force keep on significant motion increase
                }
                adaptLastMotionClass = motionClass;
              }

              previousMotion = signature;

              const decimation = calculateAdaptiveDecimation(
                motionClass,
                requestedFrameFloor,
                maxAdaptiveDecimation
              );
              const shouldSkip = shouldSkipAdaptiveFrame({
                frameNum,
                lastKeptFrame: lastAdaptiveKeptFrame,
                requestedDecimation: requestedFrameFloor,
                frameCounter: adaptFrameCounter,
                decimation,
                consecutiveSkipMs: Math.max(
                  consecutiveSkipMs,
                  lastRetainedStartUs === null
                    ? 0
                    : (presentation.startUs - lastRetainedStartUs) / 1000
                ),
              });

              adaptFrameCounter++;

              if (shouldSkip || !selectFixedFrame(presentation.startUs, frameNum)) {
                consecutiveSkipMs += frameDuration;
                smartSkippedCount++;
                const skippedPixels = pixelData;
                pixelData = null;
                globalBufferPool.release(skippedPixels);
                recordMotionDecision();
                return;
              }

              // Frame kept: reset the bounded consecutive-skip counter.
              lastAdaptiveKeptFrame = frameNum;
              consecutiveSkipMs = 0;
              lastRetainedStartUs = presentation.startUs;
            }

            // An unmeasurable frame can still obey the manual timestamp grid.
            if (
              canRunAdaptiveAnalysis &&
              manualFps !== undefined &&
              signature === null &&
              !selectFixedFrame(presentation.startUs, frameNum)
            ) {
              skippedByDecimation++;
              globalBufferPool.release(pixelData);
              pixelData = null;
              recordMotionDecision();
              return;
            }

            if (
              !pressureBeforeCopy &&
              selectPressureFrame &&
              !selectPressureFrame(presentation.startUs, frameNum)
            ) {
              skippedByDecimation++;
              const skippedPixels = pixelData;
              pixelData = null;
              globalBufferPool.release(skippedPixels);
              recordMotionDecision();
              return;
            }

            recordMotionDecision();

            // The next retained timestamp determines this frame's final hold.
            keptFrameCount++;
            let delivery: Promise<void> | void;
            try {
              const deliveredPixels = pixelData;
              pixelData = null;
              delivery = onFrameAvailable(
                deliveredPixels,
                frameDuration,
                frameNum,
                targetMemoryHandoff,
                presentation
              );
            } finally {
              releaseStagedCopy();
            }
            await delivery;
            // The consumer owns pixels from invocation, including synchronous throws.
            // Staged-copy capacity is released on invocation; this turn awaits the Promise.
          } catch (error) {
            recordConversionError(error);
            if (pixelData !== null) {
              const localPixels = pixelData;
              pixelData = null;
              try {
                globalBufferPool.release(localPixels);
              } catch (releaseError) {
                recordConversionError(releaseError);
              }
            }
          } finally {
            if (!enteredOrderedProcessing) {
              await previousProcessing;
            }
            releaseStagedCopy();
            // Taken target reservations belong to downstream work; release only untaken
            // reservations here. Release native/source ownership once.
            if (targetMemoryReservation) {
              if (!targetMemoryHandoff?.isTaken) targetMemoryReservation.release();
            } else if (stagedTargetActive) {
              releaseStagedTarget();
            }
            releaseProcessing();
            try {
              closeSourceFrame();
            } finally {
              releaseSourceReservation();
            }
          }
        })();

        // Track pending conversion for backpressure and final flush.
        // Use a self-cleaning Set: each promise removes itself on completion,
        // so pendingConversions.size always reflects actual in-flight work.
        // The inner catch records errors before releasing the ordered turn;
        // this outer catch is a final guard for cleanup-path failures.
        conversion
          .catch((err: unknown) => {
            recordConversionError(err);
          })
          .finally(() => {
            pendingConversions.delete(conversion);
          });
        pendingConversions.add(conversion);
      } catch (err) {
        // Ensure frame is always closed if error occurs before async IIFE
        frame.close();
        throw err;
      }
    },
  };

  const finishPendingPresentationFrame = (endUs: number): void => {
    const pending = pendingPresentationFrame;
    pendingPresentationFrame = null;
    if (!pending) return;
    // Transfer native ownership synchronously into the ordinary source
    // admission path. No copy or other allocation occurs between release and
    // reacquisition, and that path closes the frame on every exit.
    pending.releaseReservation();
    frameProcessor.processDecodedFrame(
      pending.frame,
      Math.min(endUs, pending.knownEndUs ?? Number.POSITIVE_INFINITY),
      pending.duplicates
    );
  };
  const getPendingPresentationFrame = (): PendingPresentationFrame | null =>
    pendingPresentationFrame;

  const decoderInit: VideoDecoderInit = {
    output(frame: VideoFrame) {
      releaseEncodedChunkForOutput(frame.timestamp);
      if (cancellationObserved) {
        frame.close();
        return;
      }
      const paddedSource =
        !paddedGifActive &&
        paddedGifSource?.wider &&
        frame.codedWidth > paddedGifSource.maxCodedWidth
          ? paddedGifSource.wider
          : activePaddedSource;
      if (!hasSafeFrameDimensions(frame, paddedSource)) {
        recordDecoderError(new Error(DECODED_FRAME_DIMENSION_LIMIT));
        frame.close();
        return;
      }
      if (decodeError || hasProcessingFailure()) {
        frame.close();
        return;
      }
      if (
        paddedGifSource &&
        paddedSource &&
        !paddedGifActive &&
        !isSafeExtent(frame.codedWidth, frame.codedHeight)
      ) {
        try {
          // Existing ordinary frames carry a different reservation and cannot
          // overlap the first padded frame. The old route rejected this frame.
          if (retainedSourceFrameBytes !== 0) {
            throw new Error(DECODED_FRAME_DIMENSION_LIMIT);
          }
          paddedGifSource.reserve(paddedSource.bytes);
          activePaddedSource = paddedSource;
          stagedLookaheadEnabled = false;
          paddedGifActive = true;
        } catch (error) {
          recordDecoderError(error);
          frame.close();
          return;
        }
      }
      if (!Number.isSafeInteger(frame.timestamp)) {
        recordDecoderError(new Error('Decoded frame has an invalid presentation timestamp'));
        frame.close();
        return;
      }
      if (lastNativeTimestampUs !== null && frame.timestamp < lastNativeTimestampUs) {
        recordDecoderError(new Error('Decoded frames have decreasing presentation timestamps'));
        frame.close();
        return;
      }
      const pending = pendingPresentationFrame;
      if (pending && frame.timestamp === pending.frame.timestamp) {
        pending.duplicates++;
        frame.close();
        return;
      }
      if (pending) {
        try {
          finishPendingPresentationFrame(frame.timestamp);
        } catch (error) {
          recordDecoderError(error);
          frame.close();
          return;
        }
      }
      // Resolving the pending frame calls the observer, which can cancel decoding.
      if (decodeError || cancellationObserved || hasProcessingFailure()) {
        frame.close();
        return;
      }
      lastNativeTimestampUs = frame.timestamp;

      const knownEndUs =
        frame.duration != null && Number.isSafeInteger(frame.duration) && frame.duration > 0
          ? frame.timestamp + frame.duration
          : null;
      if (knownEndUs === null) {
        if (demux.trimEndUs !== undefined && frame.timestamp >= demux.trimEndUs) {
          frame.close();
          return;
        }
        try {
          retainPresentationFrame(frame, null);
        } catch (error) {
          recordDecoderError(error);
          frame.close();
        }
        return;
      }
      const trimStartUs = Math.max(0, demux.trimStartUs ?? 0);
      if (frame.timestamp < trimStartUs && knownEndUs > trimStartUs) {
        try {
          retainPresentationFrame(frame, knownEndUs);
        } catch (error) {
          recordDecoderError(error);
          frame.close();
        }
        return;
      }
      frameProcessor.processDecodedFrame(frame, knownEndUs);
    },
    error(e: Error) {
      logger.warn('decoders', 'decoder-error', {
        codec: demux.config.codec,
        error: e.message,
      });
      recordDecoderError(e);
    },
  };

  try {
    if (motionMemoryBytes > 0 && frameMemoryBudget) {
      motionMemoryReservation = frameMemoryBudget.reserveAnalysis(motionMemoryBytes);
    }
    if (effectiveSmartSkip !== 'off') {
      motionSimdPrepared = await prepareMotionSimd(signal, gifPrecompiledModule);
    }
    decoder = new VideoDecoder(decoderInit);
    decoder.configure(activeConfig);
  } catch (error) {
    recordDecoderError(error);
    const primaryFailure = getLatchedFailureError() ?? normalizeFailure(error);
    throw (await cleanupDecoderLifecycle(primaryFailure)) ?? primaryFailure;
  }
  const activeDecoder = decoder;

  const supportsDequeueEvent =
    typeof activeDecoder.addEventListener === 'function' &&
    typeof activeDecoder.removeEventListener === 'function';
  const stoppedDecoding = (): boolean =>
    Boolean(signal?.aborted || decodeError || trimEndReached || hasProcessingFailure());
  const encodedCreditBlocked = (offeredBytes: number): boolean =>
    offeredBytes > 0 &&
    encodedChunkBudgetBytes !== undefined &&
    retainedEncodedChunkBytes + offeredBytes > encodedChunkBudgetBytes;
  const decodeCapacityBlocked = (offeredBytes: number): boolean =>
    activeDecoder.decodeQueueSize >= queuedSourceHeadroomCount ||
    encodedCreditBlocked(offeredBytes);
  const needsKeyBoundaryFlush = (offeredBytes: number): boolean => {
    if (encodedCreditBlocked(offeredBytes)) return true;
    const availableSourceBytes =
      FRAME_PIPELINE_MEMORY_BUDGET_BYTES -
      targetWorkingBytes -
      motionMemoryBytes -
      retainedSourceFrameBytes;
    // Native dequeue counts control messages, including ones that have
    // already left the queue without returning their matching source frame.
    const burstCapacity = Math.max(
      1,
      Math.floor(availableSourceBytes / configuredRuntimeSourceBytes)
    );
    return outstandingEncodedChunks >= burstCapacity;
  };
  const waitForCapacityChange = async (offeredBytes: number): Promise<void> => {
    if (!supportsDequeueEvent) {
      // Older implementations without EventTarget support need a bounded retry.
      await new Promise<void>((resolve) => setTimeout(resolve, 16));
      return;
    }
    await new Promise<void>((resolve) => {
      let settled = false;
      let ready = false;
      let timeoutId: ReturnType<typeof setTimeout> | null = null;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        activeDecoder.removeEventListener('dequeue', checkCapacity);
        signal?.removeEventListener('abort', checkCapacity);
        processingFailureSignal?.removeEventListener('abort', checkCapacity);
        if (timeoutId !== null) clearTimeout(timeoutId);
        if (wakeDecodeCapacityWait === checkCapacity) wakeDecodeCapacityWait = null;
        resolve();
      };
      const checkCapacity = (): void => {
        if (!ready) return;
        if (!decodeCapacityBlocked(offeredBytes) || stoppedDecoding()) {
          finish();
        }
      };
      activeDecoder.addEventListener('dequeue', checkCapacity);
      signal?.addEventListener('abort', checkCapacity);
      processingFailureSignal?.addEventListener('abort', checkCapacity);
      wakeDecodeCapacityWait = checkCapacity;
      timeoutId = setTimeout(() => {
        recordDecoderError(new Error('Video decoder queue stalled while waiting for capacity'));
      }, STALL_DETECTION_TIMEOUT_MS);
      // The queue may have drained while the listeners were being attached.
      ready = true;
      checkCapacity();
    });
  };
  const waitForDecodeCapacity = async (offeredBytes: number): Promise<boolean> => {
    const deadline = Date.now() + STALL_DETECTION_TIMEOUT_MS;
    while (decodeCapacityBlocked(offeredBytes) && !stoppedDecoding()) {
      if (!supportsDequeueEvent && Date.now() >= deadline) {
        recordDecoderError(new Error('Video decoder queue stalled while waiting for capacity'));
        break;
      }
      await waitForCapacityChange(offeredBytes);
    }
    return !stoppedDecoding();
  };

  const drainBoundaryConversions = async (): Promise<void> => {
    while (pendingConversions.size > 0 && !stoppedDecoding()) {
      await Promise.allSettled([...pendingConversions]);
    }
  };

  const flushAtKeyBoundary = async (offeredBytes: number): Promise<boolean> => {
    await drainBoundaryConversions();
    if (stoppedDecoding()) return false;
    // Only persistent source reservations, such as a pending presentation
    // frame, remain charged after conversion work drains.
    if (!needsKeyBoundaryFlush(offeredBytes) || decodeCapacityBlocked(0))
      return waitForDecodeCapacity(offeredBytes);

    usedMidstreamFlush = true;
    const interrupted = Promise.withResolvers<void>();
    // Trim can be reached by an output from this flush. Let it finish before
    // the end-of-stream path runs, but stop promptly on cancellation or failure.
    wakeDecodeCapacityWait = () => {
      if (firstPipelineFailure) interrupted.resolve();
    };
    const timeoutId = setTimeout(() => {
      recordDecoderError(new Error('Video decoder stalled while flushing for packet capacity'));
    }, STALL_DETECTION_TIMEOUT_MS);
    try {
      await Promise.race([activeDecoder.flush(), interrupted.promise]);
    } catch (error) {
      recordDecoderError(error);
    } finally {
      clearTimeout(timeoutId);
      wakeDecodeCapacityWait = null;
    }

    if (stoppedDecoding()) return false;
    await drainBoundaryConversions();
    // A completed flush does not refund any encoded reservation. Only outputs
    // with matching timestamps can make the offered packet admissible.
    return waitForDecodeCapacity(offeredBytes);
  };

  let streamedSourceDurationUs = 0;
  const activeChunkStream: AsyncIterator<EncodedVideoChunk> | AsyncGenerator<EncodedVideoChunk> =
    Symbol.asyncIterator in demux.chunks
      ? (demux.chunks as AsyncIterable<EncodedVideoChunk>)[Symbol.asyncIterator]()
      : (async function* iterateChunks(): AsyncGenerator<EncodedVideoChunk> {
          yield* demux.chunks;
        })();
  chunkStream = activeChunkStream as AsyncGenerator<EncodedVideoChunk>;
  let primaryFailure: Error | null = null;
  let decodeResult: DecodeResult | null = null;

  try {
    // Only matching outputs return byte credit. The demuxer asks for credit
    // before reading packet data and reaches EOF without another request.
    demux.setPacketReadGate?.((offeredBytes, keyCandidate) => {
      if (stoppedDecoding()) return false;
      if (
        keyCandidate &&
        !decodeCapacityBlocked(0) &&
        needsKeyBoundaryFlush(offeredBytes) &&
        keyCandidate.timestampUs > maxSubmittedTimestampUs
      ) {
        return keyCandidate.verify().then(
          (verified) =>
            verified ? flushAtKeyBoundary(offeredBytes) : waitForDecodeCapacity(offeredBytes),
          (error: unknown) => {
            if (firstPipelineFailure) return false;
            throw error;
          }
        );
      }
      // A soft frame-burst bound cannot block a dependent packet.
      return decodeCapacityBlocked(offeredBytes) ? waitForDecodeCapacity(offeredBytes) : true;
    });
    // Check native queue count and downstream frame work before asking the
    // demuxer for the next chunk.
    while (true) {
      if (signal?.aborted) {
        recordCancellation();
        break;
      }
      if (decodeError || hasProcessingFailure() || trimEndReached) break;

      if (decodeCapacityBlocked(0)) await waitForDecodeCapacity(0);

      // Backpressure on output processing: wait if too many
      // frame conversion promises are in flight. This prevents unbounded
      // memory growth when decoded frames accumulate faster than they
      // can be processed (e.g., pixel copy + encoding).
      if (pendingConversions.size >= (paddedGifActive ? 2 : maxPendingConversions)) {
        await Promise.race([...pendingConversions]);
      }

      if (signal?.aborted) {
        recordCancellation();
        break;
      }
      if (decodeError || hasProcessingFailure() || trimEndReached) break;

      const nextChunk = await activeChunkStream.next();
      if (nextChunk.done) break;
      if (trimEndReached) break;
      if (inputChunkCount >= inputChunkLimit) {
        throw new DecoderInputPacketLimitError(inputChunkLimit);
      }
      inputChunkCount++;
      if (hasProcessingFailure()) break;

      streamedSourceDurationUs += Math.max(0, nextChunk.value.duration ?? 0);

      const reservation = reserveEncodedChunk(nextChunk.value);
      try {
        activeDecoder.decode(nextChunk.value);
        maxSubmittedTimestampUs = Math.max(maxSubmittedTimestampUs, nextChunk.value.timestamp);
      } catch (error) {
        releaseEncodedChunk(reservation);
        recordDecoderError(error);
        break;
      }
    }

    if (usedMidstreamFlush) await drainBoundaryConversions();

    // Finish already-emitted lookahead work before entering the decoder flush
    // only when staged lookahead is active or flush headroom cannot fit beside
    // active worker targets.
    const shouldDrainLookahead = stagedLookaheadEnabled;
    stagedLookaheadEnabled = false;
    const mustDrainBeforeFlush =
      shouldDrainLookahead ||
      Boolean(frameMemoryBudget && !frameMemoryBudget.canFlushWithoutDrain());
    if (mustDrainBeforeFlush && !decodeError && !cancellationObserved && !hasProcessingFailure()) {
      await Promise.allSettled([...pendingConversions]);
      if (frameMemoryBudget && !decodeError && !cancellationObserved && !hasProcessingFailure()) {
        try {
          await frameMemoryBudget.waitForTargets();
        } catch (error) {
          if (!firstPipelineFailure) recordConversionError(error);
        }
      }
    }

    // A failure can surface while pre-flush work drains. Re-check the shared
    // latch so cancelled or failed codec work is reset instead of flushed.
    if (decodeError || cancellationObserved || hasProcessingFailure()) {
      try {
        activeDecoder.reset();
      } catch {
        // Preserve the failure already recorded by the shared latch.
      }
    } else {
      try {
        frameMemoryBudget?.beginDecoderFlush();
        await activeDecoder.flush();
      } catch (e) {
        recordDecoderError(e);
      }
    }
    const finalPendingFrame = getPendingPresentationFrame();
    if (!decodeError && !cancellationObserved && !hasProcessingFailure() && finalPendingFrame) {
      const startUs = finalPendingFrame.frame.timestamp;
      const metadataEndUs = Math.round(demux.duration * 1_000_000);
      const fallbackEndUs = startUs + Math.max(1, Math.round(fallbackFrameDurationMs * 1000));
      const endUs =
        finalPendingFrame.knownEndUs ??
        (Number.isSafeInteger(metadataEndUs) && metadataEndUs > startUs
          ? metadataEndUs
          : fallbackEndUs);
      // A final unknown duration has no following PTS. Prefer the validated
      // source endpoint; otherwise use one bounded (at most one second) FPS interval.
      finishPendingPresentationFrame(endUs);
    }
    // Always await pending conversions before closing decoder to avoid VideoFrame leak.
    // Use Promise.allSettled so that even if some conversions fail (e.g., due to abort),
    // we still drain all pending work and close frames properly.
    await Promise.allSettled([...pendingConversions]);
    frameMemoryBudget?.completeDecoderFlush();

    // Any frame or downstream encoding failure makes the output incomplete.
    // Preserve the first cause after every already-created frame is closed.
    const pipelineFailure = getLatchedFailureError();
    if (pipelineFailure) throw pipelineFailure;

    // Compute timing summary
    const sourceTotalMs =
      streamedSourceDurationUs > 0 ? streamedSourceDurationUs / 1000 : demux.sourceTotalMs;
    logger.info('decoders', 'Decoding complete', {
      totalInputFrames: inputFrameCount,
      outputFrames: keptFrameCount,
      skippedByDecimation,
      smartSkipped: smartSkippedCount,
      smartSkipMode: effectiveSmartSkip,
      noiseFloor: Math.round(noiseFloor * 100) / 100,
      resolution: `${width}×${height}`,
      streaming: true,
    });

    decodeResult = {
      totalInputFrames: inputFrameCount,
      consumedChunks: inputChunkCount,
      decodedFrames: inputFrameCount,
      selectedFrames: keptFrameCount,
      duplicateTimestamps,
      presentationEndUs,
      skippedByDecimation,
      smartSkipped: smartSkippedCount,
      sourceTotalMs,
    };
  } catch (error) {
    primaryFailure = normalizeFailure(error);
  }
  let finalFailure = await cleanupDecoderLifecycle(primaryFailure);
  if (!finalFailure) {
    reportDecodedProgress(inputFrameCount, true);
    finalFailure = getLatchedFailureError();
  }
  if (finalFailure) {
    throw finalFailure;
  }
  return decodeResult as DecodeResult;
}

// Codec and dimensions alone do not identify the stream's initialization data.
// Probe once per conversion without retaining previous files' descriptions.
async function resolveDecoderConfig(
  baseConfig: VideoDecoderConfig,
  hwAccel: 'prefer-hardware' | 'prefer-software'
): Promise<VideoDecoderConfig> {
  const config = { ...baseConfig, hardwareAcceleration: hwAccel, optimizeForLatency: false };
  if ((await VideoDecoder.isConfigSupported(config)).supported) return config;
  if (hwAccel === 'prefer-hardware') {
    const software = { ...config, hardwareAcceleration: 'prefer-software' as const };
    if ((await VideoDecoder.isConfigSupported(software)).supported) return software;
  }
  throw new Error(`Unsupported codec configuration: ${baseConfig.codec}`);
}
