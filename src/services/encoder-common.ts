// SPDX-License-Identifier: MIT
// Copyright (c) 2025-2026 PiesP

/**
 * Common encoder types and utilities for the conversion pipeline.
 *
 * Shared between GIF and WebP encoders to avoid duplication:
 * - EncoderOptions base interface
 * - Frame decimation calculation
 * - Progress callback types
 */

import type { ConversionFormat, ConversionQuality, SmartFrameSkipMode } from '@t/conversion-types';
import { FPS_CLAMP_MAX, MEMORY_PRESSURE_TARGET_FPS, MIN_OUTPUT_FPS } from '@utils/constants';
import { estimateManualFrames, getAutoFps, isManualFps } from '@utils/frame-rate';

import type { ProfileCopyPathRecorder, ProfileOperationRecorder } from './conversion-profiler';

/** Exact observations at the native decoder, encoder, and container boundaries. */
export interface EncoderFrameCounts {
  consumedChunks?: number;
  decodedFrames: number;
  selectedFrames?: number;
  encodedFrames: number;
  emittedFrames?: number;
  /** Zero on the JS-index route; capacity is reserved linear memory, not process usage. */
  gifRetainedMappedFrames?: number;
  gifRetainedImageDataWrites?: number;
  gifRetainedWasmCapacityBytes?: number;
  gifPooledWasmCapacityBytes?: number;
  /** Exact ABI2 software execution observations; absent on Canvas and GIF routes. */
  ownedVp8Frames?: number;
  ownedVp8Steps?: number;
  ownedVp8HostTaskYields?: number;
  ownedVp8PeakActualLinearCapacityBytes?: number;
  ownedVp8PeakReservedLinearCapacityBytes?: number;
}

/** Base options shared by all format encoders */
export interface BaseEncoderOptions {
  width: number;
  height: number;
  quality: import('@t/conversion-types').ConversionQuality;
  scale: number;
  /** Hard ceiling for frames emitted into this output. */
  maxFrames?: number | undefined;
  /** Hard ceiling for cumulative encoded output bytes. */
  maxOutputBytes?: number | undefined;
  /** Source FPS / target FPS, sampled against presentation timestamps. */
  frameDecimation?: number | undefined;
  /** Explicit upper target independent of nominal source FPS. */
  manualFps?: number | undefined;
  /** Absolute memory-pressure target for a manual cadence. */
  pressureTargetFps?: number | undefined;
  /** Explicit minimum source-frame gap; never inferred from the cadence ratio. */
  minimumSourceFrameGap?: number | undefined;
  /** Additional critical-memory time cadence applied after normal frame selection. */
  pressureCadenceRatio?: number | undefined;
  /** Callback fired after each frame is decoded */
  onFrameDecoded?: ((frameIndex: number, totalFrames: number) => void) | undefined;
  /** Updated advisory before reporting each encoded frame. */
  onOutputSizeWarning?: ((warning: boolean) => void) | undefined;
  /** Callback fired after each frame is encoded. */
  onFrameEncoded?: ((encodedFrameCount: number, totalFrames: number) => void) | undefined;
  /** Terminal exact counts, emitted after the encoder has finished consuming input. */
  onEncodingComplete?: ((counts: EncoderFrameCounts) => void) | undefined;
  /** Smart frame skip mode — similarity-based frame deduplication */
  smartFrameSkip?: SmartFrameSkipMode | undefined;
  /** Total plays (zero or omitted means forever). */
  playCount?: number | undefined;
  /** Conversion-owned memory pressure; independent of optional browser heap APIs. */
  decimationMemoryCheck?: (() => { usagePercentage: number } | null) | undefined;
  /** Existing app-specific guard after conversion-owned VP8 reservations are added. */
  assertOwnedVp8AdditionalMemoryBytes?: ((bytes: number) => void) | undefined;
  /** Development profiling callback for overlapping per-operation wall time. */
  profileOperation?: ProfileOperationRecorder | undefined;
  /** Development profiling callback for the selected frame-copy strategy. */
  profileCopyPath?: ProfileCopyPathRecorder | undefined;
}

/**
 * Calculate frame decimation ratio from source FPS to target FPS.
 *
 * Decimation reduces the number of frames sent to the encoder, which directly
 * impacts output file size, conversion time, and motion smoothness.
 *
 * The ratio is sourceFps / targetFps; the decoder samples original presentation
 * timestamps against that cadence. Keep fractional ratios (for example 30/20)
 * so they do not silently become a slower integer frame stride.
 *
 * Scale no longer affects frame rate. Resolution and frame rate are separate
 * quality axes — the user's scale choice controls output dimensions, while
 * quality (passed as targetFps by the caller) controls frame rate.
 *
 * Example (60fps source):
 *   targetFps=8  (GIF low)    → decimation=7.5 → output ~8fps
 *   targetFps=12 (GIF medium) → decimation=5  → output ~12fps
 *   targetFps=20 (GIF high)   → decimation=3  → output ~20fps
 *   targetFps=30 (WebP high) → decimation=2 → output ~30fps
 *
 * @param sourceFps - Source video frame rate
 * @param targetFps - Desired output frame rate (from a format-specific target FPS map)
 * @param forceDecimation - Legacy explicit integer source-frame override
 * @returns Source/target cadence ratio (1 = keep every frame)
 */
export function calcAutoDecimation(
  sourceFps: number,
  targetFps: number,
  forceDecimation?: number
): number {
  if (forceDecimation !== undefined && Number.isFinite(forceDecimation) && forceDecimation > 0) {
    return Math.max(1, Math.round(forceDecimation));
  }

  // Guard against unreliable fps detection: clamp to reasonable range
  const clampedFps =
    Number.isFinite(sourceFps) && sourceFps > 0
      ? Math.max(1, Math.min(sourceFps, FPS_CLAMP_MAX))
      : 1;
  const safeTargetFps = Number.isFinite(targetFps) && targetFps > 0 ? targetFps : clampedFps;

  // Preserve the fractional cadence for timestamp-based sampling.
  const baseDecimation = clampedFps > safeTargetFps ? clampedFps / safeTargetFps : 1;

  // MIN_OUTPUT_FPS guard: ensure output never drops below the floor.
  // E.g., 120fps source with 8fps target → ratio=15 → output~8fps.
  //       120fps source with 1fps target → capped ratio=40 → output~3fps.
  //       60fps source with 8fps target → ratio=7.5 → output~8fps.
  return Math.min(baseDecimation, Math.max(1, clampedFps / MIN_OUTPUT_FPS));
}

/**
 * Combine the selected quality preset with the critical-memory target without
 * ever keeping more frames than the preset already requested.
 */
export function calcMemoryPressureDecimation(sourceFps: number, targetFps: number): number {
  return Math.max(
    calcAutoDecimation(sourceFps, targetFps),
    calcAutoDecimation(sourceFps, MEMORY_PRESSURE_TARGET_FPS)
  );
}

/** Keep the normal selection grid, pressure filter, and explicit source gap separate. */
export function resolveCadencePolicy(
  sourceFps: number,
  targetFps: number,
  forceDecimation?: number,
  memoryPressureCadenceRatio?: number
): {
  frameDecimation: number;
  minimumSourceFrameGap: number;
  pressureCadenceRatio: number | undefined;
} {
  const explicitGap =
    forceDecimation !== undefined && Number.isFinite(forceDecimation) && forceDecimation > 0
      ? Math.max(1, Math.round(forceDecimation))
      : 1;
  const pressureRatio =
    memoryPressureCadenceRatio !== undefined &&
    Number.isFinite(memoryPressureCadenceRatio) &&
    memoryPressureCadenceRatio > 0
      ? Math.max(1, memoryPressureCadenceRatio)
      : 1;
  const frameDecimation = calcAutoDecimation(sourceFps, targetFps, forceDecimation);
  return {
    frameDecimation,
    minimumSourceFrameGap: explicitGap,
    pressureCadenceRatio: pressureRatio > frameDecimation ? pressureRatio : undefined,
  };
}

/** Build the shared cadence options for both main and worker routes. */
export function resolveRequestedCadence(
  sourceFps: number,
  request: {
    format: ConversionFormat;
    quality: ConversionQuality;
    forceDecimation?: number | undefined;
    manualFps?: number | undefined;
    memoryPressureCadenceRatio?: number | undefined;
    memoryPressureTargetFps?: number | undefined;
  }
) {
  const force = request.forceDecimation;
  const manualFps = isManualFps(request.format, request.manualFps) ? request.manualFps : undefined;
  const cadence = resolveCadencePolicy(
    sourceFps,
    manualFps ?? getAutoFps(request.format, request.quality),
    force,
    manualFps === undefined ? request.memoryPressureCadenceRatio : undefined
  );
  return {
    ...cadence,
    manualFps,
    pressureTargetFps:
      manualFps !== undefined &&
      manualFps > MEMORY_PRESSURE_TARGET_FPS &&
      request.memoryPressureTargetFps === MEMORY_PRESSURE_TARGET_FPS
        ? MEMORY_PRESSURE_TARGET_FPS
        : undefined,
  };
}

export function estimateCadenceFrames(
  totalFrames: number,
  clipDurationMs: number,
  { manualFps, frameDecimation, pressureCadenceRatio }: ReturnType<typeof resolveRequestedCadence>
): number {
  return manualFps !== undefined && Number.isFinite(clipDurationMs) && clipDurationMs > 0
    ? estimateManualFrames(clipDurationMs / 1_000, manualFps)
    : Math.max(1, Math.ceil(totalFrames / Math.max(frameDecimation, pressureCadenceRatio ?? 1)));
}
