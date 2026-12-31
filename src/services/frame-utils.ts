// SPDX-License-Identifier: MIT
// Copyright (c) 2025-2026 PiesP

/**
 * Frame Processing Utilities
 *
 * VideoFrame.copyTo() writes four-channel pixels (RGBA/BGRA/RGBX/BGRX) into a
 * pooled destination. Packed RGB repacks them into a second pooled buffer.
 * Canvas handles scaling, rotation, and fallback when native copies fail.
 *
 * The owned VP8 encoder can request packed RGB or opaque RGBA from the
 * same native or canvas frame source.
 *
 * BufferPool: Reuses Uint8Array allocations across frames to reduce GC.
 */

import type { ConversionRequest, VideoRotation } from '@t/conversion-types';
import {
  FRAME_PIPELINE_MEMORY_BUDGET_BYTES,
  GIF_MAX_CODED_RIGHT_PADDING,
  MAX_FRAME_PIXEL_COUNT,
} from '@utils/constants';

import type { BufferPool } from './buffer-pool';
import { getPooledBufferSize, globalBufferPool } from './buffer-pool';
import { ConversionMemoryLimitError } from './conversion-memory-limit-error';
import {
  estimateActiveFrameBytes,
  estimateRuntimeDecodedSourceFrameBytes,
  estimateSerialGifCanvasTargetBytes,
  type CpuPixelFormat,
} from './frame-memory';
import { OwnedVp8MemoryAdmissionError } from './owned-vp8-memory-admission-error';

function isMemoryAdmissionError(error: unknown): boolean {
  return (
    error instanceof OwnedVp8MemoryAdmissionError || error instanceof ConversionMemoryLimitError
  );
}

// ─── Video Dimension Resolution ────────────────────────────────────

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

// ─── Cached copyTo path ───────────────────────────────────────────
// Strategy detection result cached after first frame to avoid repeated
// try/catch fallback attempts on every frame.
// Now stored in per-conversion context to prevent cross-conversion bleed.

export type FrameCopyStrategy = 'RGBX' | 'RGBA' | 'BGRA' | 'BGRX' | 'canvas';

const NATIVE_COPY_STRATEGIES: readonly Exclude<FrameCopyStrategy, 'canvas'>[] = [
  'RGBX',
  'RGBA',
  'BGRA',
  'BGRX',
];

export interface CopyFrameOptions {
  directCanvasScale?: boolean | undefined;
  skipAlphaNormalization?: boolean | undefined;
}

export async function copyFrameToPixels(
  frame: VideoFrame,
  width: number,
  height: number,
  ctx: FrameProcessingContext,
  pixelFormat: CpuPixelFormat,
  rotation: VideoRotation = 0,
  options?: CopyFrameOptions
): Promise<Uint8Array> {
  const srcW = frame.codedWidth ?? frame.displayWidth;
  const srcH = frame.codedHeight ?? frame.displayHeight;
  const needsScaling = srcW !== width || srcH !== height;
  const needsTransform = rotation !== 0;

  if (ctx.copyPath !== 'canvas' && !needsScaling && !needsTransform) {
    const cachedStrategy = ctx.copyPath;
    if (cachedStrategy) {
      try {
        return await copyFrameNative(
          frame,
          width,
          height,
          cachedStrategy,
          pixelFormat,
          options?.skipAlphaNormalization
        );
      } catch (error) {
        if (isMemoryAdmissionError(error)) throw error;
        ctx.copyPath = null;
      }
    }

    for (const strategy of NATIVE_COPY_STRATEGIES) {
      if (strategy === cachedStrategy) continue;
      try {
        const result = await copyFrameNative(
          frame,
          width,
          height,
          strategy,
          pixelFormat,
          options?.skipAlphaNormalization
        );
        ctx.copyPath = strategy;
        return result;
      } catch (error) {
        if (isMemoryAdmissionError(error)) throw error;
        // Probe the next native layout only during first-frame strategy discovery.
      }
    }
  }
  const pixels = await copyFrameCanvas(frame, width, height, pixelFormat, rotation, options);
  ctx.copyPath = 'canvas';
  return pixels;
}

async function copyFrameNative(
  frame: VideoFrame,
  width: number,
  height: number,
  strategy: Exclude<FrameCopyStrategy, 'canvas'>,
  pixelFormat: CpuPixelFormat,
  skipAlphaNormalization = false
): Promise<Uint8Array> {
  const validBytes = width * height * 4;
  const size = frame.allocationSize({
    rect: { x: 0, y: 0, width, height },
    layout: [{ offset: 0, stride: width * 4 }],
    format: strategy,
  });
  const maxPooledBytes = getPooledBufferSize(validBytes);
  if (!Number.isSafeInteger(size) || size < validBytes || size > maxPooledBytes) {
    throw new RangeError(`Invalid ${strategy} allocation size: ${size}`);
  }
  const buffer = globalBufferPool.acquire(size);
  try {
    await frame.copyTo(buffer, {
      rect: { x: 0, y: 0, width, height },
      layout: [{ offset: 0, stride: width * 4 }],
      format: strategy,
    });
    if (pixelFormat === 'rgba') {
      normalizeOpaqueRgba(buffer, width, height, strategy, skipAlphaNormalization);
      return buffer;
    }
    const rgb = convertRGBAToRGB(buffer, width, height, strategy);
    globalBufferPool.release(buffer);
    return rgb;
  } catch (error) {
    globalBufferPool.release(buffer);
    throw error;
  }
}

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

function normalizeOpaqueRgba(
  buffer: Uint8Array,
  width: number,
  height: number,
  strategy: Exclude<FrameCopyStrategy, 'canvas'>,
  skipAlphaNormalization = false
): void {
  const swapsRedAndBlue = strategy === 'BGRA' || strategy === 'BGRX';
  if (skipAlphaNormalization && !swapsRedAndBlue) return;
  const pixels = width * height;
  if (
    IS_LITTLE_ENDIAN &&
    pixels > 0 &&
    buffer.byteOffset % Uint32Array.BYTES_PER_ELEMENT === 0 &&
    buffer.byteLength >= pixels * 4
  ) {
    const words = new Uint32Array(buffer.buffer, buffer.byteOffset, pixels);
    if (swapsRedAndBlue) {
      const alphaMask = skipAlphaNormalization ? 0 : 0xff00_0000;
      for (let index = 0; index < pixels; index++) {
        const value = words[index]!;
        words[index] =
          (skipAlphaNormalization ? value & 0xff00_0000 : alphaMask) |
          (value & 0x0000_ff00) |
          ((value & 0x0000_00ff) << 16) |
          ((value >>> 16) & 0x0000_00ff);
      }
    } else {
      for (let index = 0; index < pixels; index++) {
        words[index] = words[index]! | 0xff00_0000;
      }
    }
    return;
  }
  for (let index = 0; index < pixels; index++) {
    const offset = index * 4;
    if (swapsRedAndBlue) {
      const blue = buffer[offset]!;
      buffer[offset] = buffer[offset + 2]!;
      buffer[offset + 2] = blue;
    }
    if (!skipAlphaNormalization) buffer[offset + 3] = 255;
  }
}

/** Strategy 2: Canvas fallback for exotic formats + GPU-accelerated scaling */

// ── Canvas cache for copyFrameCanvas ──────────────────────────────
// Creating OffscreenCanvas + getContext('2d') is expensive (~0.3ms per call).
// Since every frame in a conversion uses the same (width, height),
// cache the canvas/context pair keyed by dimensions to avoid per-frame
// allocation and GPU context setup cost.

interface CachedCanvas {
  canvas: OffscreenCanvas;
  ctx: OffscreenCanvasRenderingContext2D;
}

const scaledCanvasCache = new Map<string, CachedCanvas>();

function getOrCreateCanvas(width: number, height: number): CachedCanvas {
  const key = `${width}x${height}`;
  const cached = scaledCanvasCache.get(key);
  if (cached) return cached;
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Failed to get 2d context from OffscreenCanvas');
  const entry: CachedCanvas = { canvas, ctx };
  scaledCanvasCache.set(key, entry);
  return entry;
}

/** Release all cached canvases. Call after conversion completes or on error. */
export function clearCanvasCache(): void {
  for (const entry of scaledCanvasCache.values()) {
    entry.canvas.width = 0;
    entry.canvas.height = 0;
  }
  scaledCanvasCache.clear();
}

async function copyFrameCanvas(
  frame: VideoFrame,
  width: number,
  height: number,
  pixelFormat: CpuPixelFormat,
  rotation: VideoRotation,
  options?: CopyFrameOptions
): Promise<Uint8Array> {
  const { ctx } = getOrCreateCanvas(width, height);
  const skipAlpha = options?.skipAlphaNormalization === true;

  // Clear canvas before drawing (reuses same canvas across frames)
  if (rotation !== 0) ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, width, height);

  // Try GPU-accelerated scaling via createImageBitmap first, unless the caller
  // requests direct Canvas scaling (faster on Chromium software readback paths).
  if (rotation === 0) {
    if (frame.displayWidth === width && frame.displayHeight === height) {
      ctx.drawImage(frame, 0, 0);
      const imageData = ctx.getImageData(0, 0, width, height);
      return convertImageData(imageData, width, height, pixelFormat, skipAlpha);
    }

    if (options?.directCanvasScale === true) {
      ctx.drawImage(frame, 0, 0, width, height);
      const imageData = ctx.getImageData(0, 0, width, height);
      return convertImageData(imageData, width, height, pixelFormat, skipAlpha);
    }

    try {
      const bitmap = await createImageBitmap(frame, {
        resizeWidth: width,
        resizeHeight: height,
        resizeQuality: 'medium',
      });
      try {
        ctx.drawImage(bitmap, 0, 0);
      } finally {
        bitmap.close();
      }
      const imageData = ctx.getImageData(0, 0, width, height);
      return convertImageData(imageData, width, height, pixelFormat, skipAlpha);
    } catch (error) {
      if (isMemoryAdmissionError(error)) throw error;
      // Fallback: canvas drawImage with source→dest rect scaling
    }
  }

  const drawWidth = rotation === 90 || rotation === 270 ? height : width;
  const drawHeight = rotation === 90 || rotation === 270 ? width : height;
  try {
    if (rotation === 90) {
      ctx.translate(width, 0);
      ctx.rotate(Math.PI / 2);
    } else if (rotation === 180) {
      ctx.translate(width, height);
      ctx.rotate(Math.PI);
    } else if (rotation === 270) {
      ctx.translate(0, height);
      ctx.rotate(-Math.PI / 2);
    }
    // The five-argument overload uses VideoFrame's visible intrinsic image.
    // Using coded dimensions as a source rectangle can include padded codec rows.
    ctx.drawImage(frame, 0, 0, drawWidth, drawHeight);
  } finally {
    if (rotation !== 0) ctx.setTransform(1, 0, 0, 1, 0, 0);
  }

  const imageData = ctx.getImageData(0, 0, width, height);
  return convertImageData(imageData, width, height, pixelFormat, skipAlpha);
}

function convertImageData(
  imageData: ImageData,
  width: number,
  height: number,
  pixelFormat: CpuPixelFormat,
  skipAlphaNormalization = false
): Uint8Array {
  const validBytes = width * height * 4;
  if (imageData.data.byteLength < validBytes) {
    throw new RangeError(
      `Canvas RGBA buffer is too small: expected ${validBytes} bytes, got ${imageData.data.byteLength}`
    );
  }
  const rgba = new Uint8Array(
    imageData.data.buffer as ArrayBuffer,
    imageData.data.byteOffset,
    validBytes
  );
  if (pixelFormat === 'rgb') return convertRGBAToRGB(rgba, width, height, 'RGBA');
  if (skipAlphaNormalization) return rgba;
  if (IS_LITTLE_ENDIAN && validBytes > 0 && rgba.byteOffset % Uint32Array.BYTES_PER_ELEMENT === 0) {
    const words = new Uint32Array(rgba.buffer, rgba.byteOffset, validBytes >>> 2);
    for (let index = 0; index < words.length; index++) words[index] = words[index]! | 0xff00_0000;
  } else {
    for (let offset = 3; offset < validBytes; offset += 4) rgba[offset] = 255;
  }
  return rgba;
}

/**
 * Fast RGBA→RGB conversion using Uint32Array bitwise operations.
 *
 * Reads 4 bytes at a time as a single uint32, then extracts R/G/B with bit shifts.
 * ~2-3x faster than per-pixel byte copying for large frames.
 *
 * @param src - Source 4-channel buffer (RGBA, BGRA, RGBX, or BGRX)
 * @param width - Frame width in pixels
 * @param height - Frame height in pixels
 * @param format - Source channel order
 * @returns New RGB buffer (pooled)
 */
export function convertRGBAToRGB(
  src: Uint8Array,
  width: number,
  height: number,
  format: 'RGBA' | 'BGRA' | 'RGBX' | 'BGRX',
  pool?: BufferPool
): Uint8Array {
  const pixelCount = width * height;
  const targetPool = pool ?? globalBufferPool;
  const dst = targetPool.acquire(pixelCount * 3);

  // The source view itself must contain the complete RGBA payload. Checking the
  // underlying ArrayBuffer would incorrectly allow reads past a subarray's end.
  const needsBytes = pixelCount * 4;
  if (src.byteLength < needsBytes) {
    targetPool.release(dst);
    throw new RangeError(
      `RGBA source buffer is too small: expected ${needsBytes} bytes, got ${src.byteLength}`
    );
  }

  // Uint32Array requires a 4-byte-aligned byteOffset. Unaligned views are
  // valid input, so use the byte-wise path for them instead of throwing.
  if (needsBytes > 0 && src.byteOffset % Uint32Array.BYTES_PER_ELEMENT === 0) {
    // Fast path: 4-byte-at-a-time Uint32 reads, packing 4 pixels -> 3 u32 writes when aligned.
    const src32 = new Uint32Array(src.buffer, src.byteOffset, pixelCount);
    let start = 0;
    if (IS_LITTLE_ENDIAN && dst.byteOffset % Uint32Array.BYTES_PER_ELEMENT === 0) {
      const quads = pixelCount >>> 2;
      const dst32 = new Uint32Array(dst.buffer, dst.byteOffset, quads * 3);
      if (format === 'RGBA' || format === 'RGBX') {
        for (let q = 0, s = 0, d = 0; q < quads; q++, s += 4, d += 3) {
          const p0 = src32[s]!;
          const p1 = src32[s + 1]!;
          const p2 = src32[s + 2]!;
          const p3 = src32[s + 3]!;
          dst32[d] = (p0 & 0x00ff_ffff) | ((p1 & 0xff) << 24);
          dst32[d + 1] = ((p1 >>> 8) & 0xffff) | ((p2 & 0xffff) << 16);
          dst32[d + 2] = ((p2 >>> 16) & 0xff) | ((p3 & 0x00ff_ffff) << 8);
        }
      } else {
        for (let q = 0, s = 0, d = 0; q < quads; q++, s += 4, d += 3) {
          const r0 = src32[s]!;
          const r1 = src32[s + 1]!;
          const r2 = src32[s + 2]!;
          const r3 = src32[s + 3]!;
          const p0 = ((r0 & 0xff) << 16) | (r0 & 0xff00) | ((r0 >>> 16) & 0xff);
          const p1 = ((r1 & 0xff) << 16) | (r1 & 0xff00) | ((r1 >>> 16) & 0xff);
          const p2 = ((r2 & 0xff) << 16) | (r2 & 0xff00) | ((r2 >>> 16) & 0xff);
          const p3 = ((r3 & 0xff) << 16) | (r3 & 0xff00) | ((r3 >>> 16) & 0xff);
          dst32[d] = p0 | ((p1 & 0xff) << 24);
          dst32[d + 1] = ((p1 >>> 8) & 0xffff) | ((p2 & 0xffff) << 16);
          dst32[d + 2] = ((p2 >>> 16) & 0xff) | (p3 << 8);
        }
      }
      start = quads << 2;
    }
    if (format === 'RGBA' || format === 'RGBX') {
      // RGBA: R=byte0, G=byte1, B=byte2, A/X=byte3 (little-endian: 0xAABBGGRR in uint32)
      for (let i = start; i < pixelCount; i++) {
        const v = src32[i]!;
        const dstIdx = i * 3;
        dst[dstIdx] = v & 0xff; // R
        dst[dstIdx + 1] = (v >> 8) & 0xff; // G
        dst[dstIdx + 2] = (v >> 16) & 0xff; // B
      }
    } else {
      // BGRA/BGRX: B=byte0, G=byte1, R=byte2, A/X=byte3
      for (let i = start; i < pixelCount; i++) {
        const v = src32[i]!;
        const dstIdx = i * 3;
        dst[dstIdx] = (v >> 16) & 0xff; // R (from byte 2)
        dst[dstIdx + 1] = (v >> 8) & 0xff; // G (from byte 1)
        dst[dstIdx + 2] = v & 0xff; // B (from byte 0)
      }
    }
  } else {
    // Fallback: per-byte copy for an unaligned source view.
    if (format === 'RGBA' || format === 'RGBX') {
      for (let i = 0; i < pixelCount; i++) {
        const srcIdx = i * 4;
        const dstIdx = i * 3;
        dst[dstIdx] = src[srcIdx]!; // R
        dst[dstIdx + 1] = src[srcIdx + 1]!; // G
        dst[dstIdx + 2] = src[srcIdx + 2]!; // B
      }
    } else {
      // BGRA/BGRX: B=byte0, G=byte1, R=byte2
      for (let i = 0; i < pixelCount; i++) {
        const srcIdx = i * 4;
        const dstIdx = i * 3;
        dst[dstIdx] = src[srcIdx + 2]!; // R
        dst[dstIdx + 1] = src[srcIdx + 1]!; // G
        dst[dstIdx + 2] = src[srcIdx]!; // B
      }
    }
  }

  return dst;
}

// ─── Per-conversion pixel-copy state ───────────────────────────────

export interface FrameProcessingContext {
  /** Exact successful copy strategy, detected once per conversion. */
  copyPath: FrameCopyStrategy | null;
}

/**
 * Create a fresh per-conversion frame processing context.
 * Call this at the start of each decodeFrames invocation.
 */
export function createFrameProcessingContext(): FrameProcessingContext {
  return {
    copyPath: null,
  };
}

// ─── Bounded, approximate frame-motion comparison ──────────────────

const MOTION_TILE_COLUMNS = 16;
const MOTION_TILE_COUNT = MOTION_TILE_COLUMNS * MOTION_TILE_COLUMNS;
const MOTION_CHANNELS = 3;

/** Two ordered signatures, including all typed-array backing storage. */
export const MOTION_SIGNATURE_PEAK_BYTES =
  2 * MOTION_TILE_COUNT * (MOTION_CHANNELS * (3 + 4 + 8 + 8) + 4);

/**
 * RGB area statistics for a fixed spatial grid. Every source pixel contributes
 * to one tile. Color sums and first spatial moments retain cursor position
 * within tiles; each retained signature owns 18,688 bytes at any frame size.
 * This is an approximation: different images can have equal tile statistics,
 * including rearrangements that preserve all first moments and color extrema.
 */
export interface MotionSignature {
  readonly width: number;
  readonly height: number;
  readonly means: Uint8Array;
  readonly colorSums: Uint32Array;
  readonly minima: Uint8Array;
  readonly maxima: Uint8Array;
  readonly counts: Uint32Array;
  readonly horizontalMoments: Float64Array;
  readonly verticalMoments: Float64Array;
}

export interface MotionComparison {
  /** Area-weighted mean of RGB tile differences, in the 0–255 range. */
  readonly globalDistance: number;
  /** Strongest tile change, including a guarded color-extrema change. */
  readonly localDistance: number;
  /** Conservative motion score suitable for existing skip thresholds. */
  readonly distance: number;
}

export function computeMotionSignature(
  pixelData: Uint8Array,
  width: number,
  height: number,
  pixelStride: 3 | 4 = 3
): MotionSignature {
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    width > MAX_FRAME_PIXEL_COUNT / height ||
    pixelData.byteLength < width * height * pixelStride
  ) {
    throw new RangeError('Invalid motion signature frame dimensions or pixels');
  }

  const sums = new Uint32Array(MOTION_TILE_COUNT * MOTION_CHANNELS);
  const counts = new Uint32Array(MOTION_TILE_COUNT);
  // Keep unrounded integer sums. At the hard pixel ceiling, tile-relative
  // coordinates keep every weighted sum below Number.MAX_SAFE_INTEGER.
  const horizontalMoments = new Float64Array(sums.length);
  const verticalMoments = new Float64Array(sums.length);
  const minima = new Uint8Array(sums.length);
  const maxima = new Uint8Array(sums.length);
  minima.fill(255);

  const means = new Uint8Array(sums.length);
  function storeChannel(
    index: number,
    count: number,
    sum: number,
    horizontal: number,
    vertical: number,
    min: number,
    max: number
  ) {
    sums[index] = sum;
    horizontalMoments[index] = horizontal;
    verticalMoments[index] = vertical;
    minima[index] = min;
    maxima[index] = max;
    means[index] = Math.round(sum / count);
  }

  // Invert floor(pixel * 16 / size) once per tile. Equal endpoints leave
  // empty tiles untouched when a dimension is smaller than the grid.
  for (let tileRow = 0; tileRow < MOTION_TILE_COLUMNS; tileRow++) {
    const top = Math.ceil((tileRow * height) / MOTION_TILE_COLUMNS);
    const bottom = Math.ceil(((tileRow + 1) * height) / MOTION_TILE_COLUMNS);
    for (let tileColumn = 0; tileColumn < MOTION_TILE_COLUMNS; tileColumn++) {
      const left = Math.ceil((tileColumn * width) / MOTION_TILE_COLUMNS);
      const right = Math.ceil(((tileColumn + 1) * width) / MOTION_TILE_COLUMNS);
      const count = (bottom - top) * (right - left);
      if (count === 0) continue;
      const tile = tileRow * MOTION_TILE_COLUMNS + tileColumn;
      counts[tile] = count;
      // Read interleaved RGB together. Keep the three channels in local
      // accumulators so each pixel needs only one offset and tile coordinate.
      let redSum = 0,
        greenSum = 0,
        blueSum = 0;
      let redX = 0,
        greenX = 0,
        blueX = 0;
      let redY = 0,
        greenY = 0,
        blueY = 0;
      let redMin = 255,
        greenMin = 255,
        blueMin = 255;
      let redMax = 0,
        greenMax = 0,
        blueMax = 0;
      for (let y = top; y < bottom; y++) {
        let rowRed = 0,
          rowGreen = 0,
          rowBlue = 0;
        let offset = (y * width + left) * pixelStride;
        for (let x = left; x < right; x++, offset += pixelStride) {
          const dx = x - left;
          const red = pixelData[offset]!;
          const green = pixelData[offset + 1]!;
          const blue = pixelData[offset + 2]!;
          rowRed += red;
          rowGreen += green;
          rowBlue += blue;
          redX += red * dx;
          greenX += green * dx;
          blueX += blue * dx;
          redMin = Math.min(redMin, red);
          greenMin = Math.min(greenMin, green);
          blueMin = Math.min(blueMin, blue);
          redMax = Math.max(redMax, red);
          greenMax = Math.max(greenMax, green);
          blueMax = Math.max(blueMax, blue);
        }
        const dy = y - top;
        redSum += rowRed;
        greenSum += rowGreen;
        blueSum += rowBlue;
        redY += rowRed * dy;
        greenY += rowGreen * dy;
        blueY += rowBlue * dy;
      }
      const index = tile * MOTION_CHANNELS;
      storeChannel(index, count, redSum, redX, redY, redMin, redMax);
      storeChannel(index + 1, count, greenSum, greenX, greenY, greenMin, greenMax);
      storeChannel(index + 2, count, blueSum, blueX, blueY, blueMin, blueMax);
    }
  }
  return {
    width,
    height,
    means,
    colorSums: sums,
    minima,
    maxima,
    counts,
    horizontalMoments,
    verticalMoments,
  };
}

export function compareMotionSignatures(
  current: MotionSignature,
  previous: MotionSignature
): MotionComparison {
  if (current.width !== previous.width || current.height !== previous.height) {
    throw new RangeError('Motion signatures must have matching dimensions');
  }

  let weightedDistance = 0;
  let localDistance = 0;
  for (let tile = 0; tile < MOTION_TILE_COUNT; tile++) {
    const count = current.counts[tile]!;
    if (count === 0) continue;
    let meanDifference = 0;
    let extremaDifference = 0;
    let spatialChange = false;
    let appearanceChange = false;
    let colorRange = 0;
    for (let channel = 0; channel < MOTION_CHANNELS; channel++) {
      const offset = tile * MOTION_CHANNELS + channel;
      meanDifference += Math.abs(current.means[offset]! - previous.means[offset]!);
      const channelRange = Math.max(
        current.maxima[offset]! - current.minima[offset]!,
        previous.maxima[offset]! - previous.minima[offset]!
      );
      spatialChange ||=
        channelRange >= 64 &&
        current.colorSums[offset] === previous.colorSums[offset] &&
        Math.max(
          Math.abs(current.horizontalMoments[offset]! - previous.horizontalMoments[offset]!),
          Math.abs(current.verticalMoments[offset]! - previous.verticalMoments[offset]!)
        ) >= channelRange;
      appearanceChange ||=
        Math.abs(current.colorSums[offset]! - previous.colorSums[offset]!) >= 64 &&
        channelRange >= 64;
      colorRange = Math.max(
        colorRange,
        current.maxima[offset]! - current.minima[offset]!,
        previous.maxima[offset]! - previous.minima[offset]!
      );
      extremaDifference = Math.max(
        extremaDifference,
        Math.abs(current.minima[offset]! - previous.minima[offset]!),
        Math.abs(current.maxima[offset]! - previous.maxima[offset]!)
      );
    }
    const tileDistance = meanDifference / MOTION_CHANNELS;
    weightedDistance += tileDistance * count;
    // A single changed codec-noise pixel should not dominate an otherwise
    // unchanged tile. Strong extrema count only when its area mean moved too.
    const safeguardedDistance =
      tileDistance >= 1 && extremaDifference >= 32
        ? Math.max(tileDistance, extremaDifference)
        : tileDistance;
    // A high-contrast cursor/text change must survive dilution in a large tile.
    // Require stable unrounded channel sums and a contrast-sized displacement
    // so a one-level codec fluctuation cannot alone trigger the safeguard.
    // Balanced textured noise may still be retained; this is approximate motion
    // detection, never a lossless equality decision.
    const spatialSafeguard = (spatialChange && colorRange >= 64) || appearanceChange ? 7 : 0;
    localDistance = Math.max(localDistance, safeguardedDistance, spatialSafeguard);
  }

  const globalDistance = weightedDistance / (current.width * current.height);
  return { globalDistance, localDistance, distance: Math.max(globalDistance, localDistance) };
}

/**
 * Get the approximate motion threshold for a given smart skip mode.
 * Returns -1 for 'off' (never skip).*/
export function getSkipThreshold(mode: 'off' | 'low' | 'medium' | 'high' | 'adaptive'): number {
  switch (mode) {
    case 'off':
      return -1;
    case 'adaptive':
      return -2; // signal for adaptive motion-classified decimation
    case 'low':
      return 1.5;
    case 'medium':
      return 3;
    case 'high':
      return 6;
  }
}
