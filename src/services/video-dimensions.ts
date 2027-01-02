// SPDX-License-Identifier: MIT
// Copyright (c) 2025-2026 PiesP

/**
 * Pure video dimension and half-scale GIF planning helpers.
 * Kept free of runtime codec/WASM imports so eager UI chunks stay small.
 */

import type { ConversionRequest, VideoRotation } from '@t/conversion-types';
import {
  FRAME_PIPELINE_MEMORY_BUDGET_BYTES,
  GIF_MAX_CODED_RIGHT_PADDING,
  MAX_FRAME_PIXEL_COUNT,
} from '@utils/constants';

import {
  estimateActiveFrameBytes,
  estimateRuntimeDecodedSourceFrameBytes,
  estimateSerialGifCanvasTargetBytes,
} from './frame-memory';

export interface VideoConfigWithDimensions {
  codec?: string | undefined;
  codedWidth?: number | undefined;
  codedHeight?: number | undefined;
  displayAspectWidth?: number | undefined;
  displayAspectHeight?: number | undefined;
  displayWidth?: number | undefined;
  displayHeight?: number | undefined;
  rotation?: VideoRotation | undefined;
}

/**
 * Resolve square-pixel output dimensions from decoder config, preferring display
 * aspect dimensions over coded dimensions and raw display dimensions.
 * Returns null if no valid dimensions can be determined.
 */
export function resolveVideoDimensions(
  config: VideoConfigWithDimensions
): { width: number; height: number } | null {
  if (
    config.rotation !== undefined &&
    config.rotation !== 0 &&
    config.rotation !== 90 &&
    config.rotation !== 180 &&
    config.rotation !== 270
  ) {
    return null;
  }
  const hasDisplayAspect =
    config.displayAspectWidth !== undefined || config.displayAspectHeight !== undefined;
  const width = hasDisplayAspect
    ? config.displayAspectWidth
    : (config.codedWidth ?? config.displayWidth);
  const height = hasDisplayAspect
    ? config.displayAspectHeight
    : (config.codedHeight ?? config.displayHeight);

  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width === undefined ||
    height === undefined ||
    width <= 0 ||
    height <= 0 ||
    width > MAX_FRAME_PIXEL_COUNT / height
  ) {
    return null;
  }
  return config.rotation === 90 || config.rotation === 270
    ? { width: height, height: width }
    : { width, height };
}

/** Compute the bounded serial GIF route for configured or native padded geometry. */
export function planHalfScaleGifSource(
  config: VideoConfigWithDimensions,
  settings: Pick<ConversionRequest, 'scale' | 'smartFrameSkip'>
) {
  const {
    codedWidth: width,
    codedHeight: height,
    displayAspectWidth,
    displayAspectHeight,
  } = config;
  const hasDisplayAspect = displayAspectWidth !== undefined || displayAspectHeight !== undefined;
  if (
    settings.scale !== 0.5 ||
    (settings.smartFrameSkip ?? 'off') !== 'off' ||
    (config.rotation ?? 0) !== 0 ||
    width === undefined ||
    height === undefined ||
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width < 1 ||
    height < 1 ||
    (hasDisplayAspect && (displayAspectWidth !== width || displayAspectHeight !== height))
  ) {
    return null;
  }

  const paddedWidth = width + GIF_MAX_CODED_RIGHT_PADDING;
  if (
    paddedWidth <= MAX_FRAME_PIXEL_COUNT / height ||
    paddedWidth > FRAME_PIPELINE_MEMORY_BUDGET_BYTES / height
  ) {
    return null;
  }
  const configuredAboveCap = width > MAX_FRAME_PIXEL_COUNT / height;
  const targetWidth = Math.max(1, Math.floor(width / 2));
  const targetHeight = Math.max(1, Math.floor(height / 2));
  const targetBytes = configuredAboveCap
    ? estimateSerialGifCanvasTargetBytes(targetWidth, targetHeight)
    : estimateActiveFrameBytes(targetWidth, targetHeight, 'rgba');
  const paddedBytes = estimateRuntimeDecodedSourceFrameBytes(
    paddedWidth,
    height,
    width,
    height,
    null
  );
  // Keep two source owners beside a single target resize. For an already
  // above-limit input, reserve the remaining space so measured native row
  // padding fits only when charged to the same two source slots.
  const sourceCapacity = Math.floor((FRAME_PIPELINE_MEMORY_BUDGET_BYTES - targetBytes) / 2);
  if (paddedBytes > sourceCapacity) return null;
  // Profile-0 VP9 can expose 80 native right columns on a below-cap
  // source. Keep a separate wider reservation for frames that need it.
  const vp9Width = width + 80;
  const vp9Bytes =
    !configuredAboveCap && config.codec?.startsWith('vp09.00.')
      ? estimateRuntimeDecodedSourceFrameBytes(vp9Width, height, width, height, null)
      : null;
  const wider =
    vp9Bytes !== null && vp9Bytes <= sourceCapacity
      ? { sourceBytes: vp9Bytes, maxCodedWidth: vp9Width, frameBytes: 2 * vp9Bytes + targetBytes }
      : undefined;
  const sourceBytes = configuredAboveCap ? sourceCapacity : paddedBytes;
  return {
    width,
    height,
    sourceBytes,
    maxCodedWidth: paddedWidth,
    frameBytes: 2 * sourceBytes + targetBytes,
    wider,
    configuredAboveCap,
  };
}

/** Keep ordinary dimension checks and allow the serial plan only for half-scale GIF. */
export function resolveConversionDimensions(
  config: VideoConfigWithDimensions,
  options: Pick<ConversionRequest, 'format' | 'scale' | 'smartFrameSkip'>
): { width: number; height: number } | null {
  const ordinary = resolveVideoDimensions(config);
  if (ordinary || options.format !== 'gif') return ordinary;
  const plan = planHalfScaleGifSource(config, options);
  return plan ? { width: plan.width, height: plan.height } : null;
}
