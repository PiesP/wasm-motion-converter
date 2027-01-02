// SPDX-License-Identifier: MIT
// Copyright (c) 2025-2026 PiesP

/**
 * WebP Encoder Worker
 *
 * Each worker receives opaque RGBA frame data + dimensions + quality, uses
 * OffscreenCanvas.convertToBlob() for fast WebP encoding, then extracts
 * and returns the VP8 bitstream.
 *
 * Protocol:
 *   Main → Worker: { id, rgbaData, width, height, quality }
 *   Worker → Main: { id, bitstream, iccProfile } or { id, error }
 *   iccProfile is null when absent. Transfer the bitstream and any ICC profile.
 */

import { getErrorMessage } from '@piesp/browser-core/error';
import { isRecord } from '@piesp/browser-core/util';
import type { VideoRotation } from '@t/conversion-types';
import { MAX_FRAME_PIXEL_COUNT } from '@utils/constants';

type GifPaletteUtils = typeof import('./gif-palette-utils');
import type { GifScalarQuantizer } from './gif-scalar-wasm';
import type { OwnedVp8Encoder, OwnedVp8Settings } from './owned-vp8-core';
import { takeCanvasWebpForTransfer } from './webp-bitstream';

// ─── Worker Entry Point ────────────────────────────────────────────

interface EncodeRequest {
  id: number;
  rgbaData: Uint8Array;
  width: number;
  height: number;
  quality: number;
}

interface DirectFrameEncodeRequest {
  id: number;
  frame: VideoFrame;
  width: number;
  height: number;
  quality: number;
  rotation?: VideoRotation | undefined;
}

const RGBA_BYTES_PER_PIXEL = 4;

function isEncodeTaskId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isValidRotation(value: unknown): value is VideoRotation | undefined {
  return value === undefined || value === 0 || value === 90 || value === 180 || value === 270;
}

function closeVideoFrameSafe(frame: unknown): void {
  if (typeof VideoFrame !== 'undefined' && frame instanceof VideoFrame) {
    try {
      frame.close();
    } catch {
      // Already closed or detached.
    }
  }
}

function isDirectFrameRequest(value: unknown): value is DirectFrameEncodeRequest {
  if (!isRecord(value)) return false;
  if (typeof VideoFrame === 'undefined' || !(value.frame instanceof VideoFrame)) return false;
  if (!isEncodeTaskId(value.id)) return false;
  if (!isPositiveSafeInteger(value.width) || !isPositiveSafeInteger(value.height)) return false;
  if (!isValidRotation(value.rotation)) return false;
  if (
    typeof value.quality !== 'number' ||
    !Number.isFinite(value.quality) ||
    value.quality < 0 ||
    value.quality > 1
  ) {
    return false;
  }
  const pixelCount = value.width * value.height;
  return Number.isSafeInteger(pixelCount) && pixelCount <= MAX_FRAME_PIXEL_COUNT;
}

function isEncodeRequest(value: unknown): value is EncodeRequest {
  if (!isRecord(value)) return false;
  if (!isEncodeTaskId(value.id)) return false;
  if (!(value.rgbaData instanceof Uint8Array)) return false;
  if (!isPositiveSafeInteger(value.width)) return false;
  if (!isPositiveSafeInteger(value.height)) return false;
  if (
    typeof value.quality !== 'number' ||
    !Number.isFinite(value.quality) ||
    value.quality < 0 ||
    value.quality > 1
  ) {
    return false;
  }
  const pixelCount = value.width * value.height;
  const expectedRgbaBytes = pixelCount * RGBA_BYTES_PER_PIXEL;
  const maxPooledRgbaBytes = 2 ** Math.ceil(Math.log2(expectedRgbaBytes));
  return (
    Number.isSafeInteger(pixelCount) &&
    pixelCount <= MAX_FRAME_PIXEL_COUNT &&
    value.rgbaData.buffer instanceof ArrayBuffer &&
    value.rgbaData.byteLength >= expectedRgbaBytes &&
    value.rgbaData.byteLength <= maxPooledRgbaBytes &&
    value.rgbaData.buffer.byteLength <= maxPooledRgbaBytes &&
    value.rgbaData.byteOffset <= value.rgbaData.buffer.byteLength - expectedRgbaBytes
  );
}

let canvas: OffscreenCanvas | null = null;
let ctx: CanvasRenderingContext2D | null = null;
let lastWidth = 0;
let lastHeight = 0;

let directCanvas: OffscreenCanvas | null = null;
let directCtx: CanvasRenderingContext2D | null = null;
let directWidth = 0;
let directHeight = 0;

function ensureCanvas(
  width: number,
  height: number
): { canvas: OffscreenCanvas; ctx: CanvasRenderingContext2D } {
  if (!canvas || lastWidth !== width || lastHeight !== height) {
    canvas = new OffscreenCanvas(width, height);
    const c = canvas.getContext('2d', {
      willReadFrequently: true,
    }) as CanvasRenderingContext2D | null;
    if (!c) throw new Error('Failed to get 2D context from OffscreenCanvas');
    ctx = c;
    lastWidth = width;
    lastHeight = height;
  }
  return { canvas: canvas!, ctx: ctx! };
}

function ensureDirectCanvas(
  width: number,
  height: number
): { canvas: OffscreenCanvas; ctx: CanvasRenderingContext2D } {
  if (!directCanvas || directWidth !== width || directHeight !== height) {
    directCanvas = new OffscreenCanvas(width, height);
    const c = directCanvas.getContext('2d', {
      alpha: false,
      willReadFrequently: false,
    }) as CanvasRenderingContext2D | null;
    if (!c) throw new Error('Failed to get 2D context from OffscreenCanvas');
    directCtx = c;
    directWidth = width;
    directHeight = height;
  }
  return { canvas: directCanvas!, ctx: directCtx! };
}

async function handleEncode(
  request: EncodeRequest
): Promise<{ id: number; bitstream: Uint8Array; iccProfile: Uint8Array | null }> {
  const { id, rgbaData, width, height, quality } = request;

  // Get or create cached OffscreenCanvas
  const { canvas: offscreen, ctx: offCtx } = ensureCanvas(width, height);

  const pixelCount = width * height;
  const exactRgba = new Uint8ClampedArray(
    rgbaData.buffer as ArrayBuffer,
    rgbaData.byteOffset,
    pixelCount * RGBA_BYTES_PER_PIXEL
  );
  const imageData = new ImageData(exactRgba, width, height);
  offCtx.putImageData(imageData, 0, 0);

  // Encode to WebP via convertToBlob
  const blob = await offscreen.convertToBlob({
    type: 'image/webp',
    quality,
  });

  if (!blob || blob.size === 0) {
    throw new Error(`convertToBlob returned ${blob ? 'empty' : 'null'} for frame`);
  }

  // Always use full VP8 bitstream extraction. convertToBlob may produce VP8X
  // (extended) format for any frame, not just the first. The former fast-path
  // assumption (simple VP8 at offset 20) produced garbage bitstreams for VP8X
  // frames, resulting in broken animated WebP output.
  const { bitstream, iccProfile } = takeCanvasWebpForTransfer(await blob.arrayBuffer());

  return { id, bitstream, iccProfile };
}

async function handleDirectFrameEncode(
  request: DirectFrameEncodeRequest
): Promise<{ id: number; bitstream: Uint8Array; iccProfile: Uint8Array | null }> {
  const { id, frame, width, height, quality } = request;
  const rotation = request.rotation ?? 0;
  try {
    const { canvas: offscreen, ctx: offCtx } = ensureDirectCanvas(width, height);
    if (rotation !== 0) offCtx.setTransform(1, 0, 0, 1, 0, 0);
    const drawWidth = rotation === 90 || rotation === 270 ? height : width;
    const drawHeight = rotation === 90 || rotation === 270 ? width : height;
    try {
      if (rotation === 90) {
        offCtx.translate(width, 0);
        offCtx.rotate(Math.PI / 2);
      } else if (rotation === 180) {
        offCtx.translate(width, height);
        offCtx.rotate(Math.PI);
      } else if (rotation === 270) {
        offCtx.translate(0, height);
        offCtx.rotate(-Math.PI / 2);
      }
      offCtx.drawImage(frame, 0, 0, drawWidth, drawHeight);
    } finally {
      if (rotation !== 0) offCtx.setTransform(1, 0, 0, 1, 0, 0);
      closeVideoFrameSafe(frame);
    }

    const blob = await offscreen.convertToBlob({
      type: 'image/webp',
      quality,
    });
    if (!blob || blob.size === 0) {
      throw new Error(`convertToBlob returned ${blob ? 'empty' : 'null'} for frame`);
    }
    const { bitstream, iccProfile } = takeCanvasWebpForTransfer(await blob.arrayBuffer());
    return { id, bitstream, iccProfile };
  } finally {
    closeVideoFrameSafe(frame);
  }
}

// ─── Parallel WASM Worker State ───────────────────────────────────

let vp8Encoder: OwnedVp8Encoder | null = null;
let vp8LinearCapacityBytes = 0;
let vp8CopyStrategy: 'BGRA' | 'BGRX' | 'RGBX' | 'canvas' | null = null;

function isDefaultColorSpace(frame: VideoFrame): boolean {
  const space = frame.colorSpace;
  return (
    space.primaries == null &&
    space.matrix == null &&
    space.transfer == null &&
    space.fullRange === false
  );
}

function canCopyNativeVp8Frame(frame: VideoFrame, width: number, height: number): boolean {
  if (frame.displayWidth !== width || frame.displayHeight !== height) return false;
  if ((frame.codedWidth ?? width) === width && (frame.codedHeight ?? height) === height) {
    return true;
  }
  const rect = frame.visibleRect;
  return (
    Boolean(rect) &&
    rect!.x === 0 &&
    rect!.y === 0 &&
    rect!.width === width &&
    rect!.height === height &&
    isDefaultColorSpace(frame)
  );
}

function canCopyNativeVp8SourceFrame(frame: VideoFrame): boolean {
  const width = frame.displayWidth;
  const height = frame.displayHeight;
  if (
    width <= 0 ||
    height <= 0 ||
    ('rotation' in frame && frame.rotation !== 0) ||
    ('flip' in frame && frame.flip)
  ) {
    return false;
  }
  if ((frame.codedWidth ?? width) === width && (frame.codedHeight ?? height) === height) {
    return true;
  }
  const rect = frame.visibleRect;
  return (
    Boolean(rect) &&
    rect!.x === 0 &&
    rect!.y === 0 &&
    rect!.width === width &&
    rect!.height === height &&
    isDefaultColorSpace(frame)
  );
}

function canReadGifSourceFrame(frame: VideoFrame): boolean {
  if (
    frame.format !== 'I420' &&
    frame.format !== 'I422' &&
    frame.format !== 'I444' &&
    frame.format !== 'NV12'
  )
    return false;
  const width = frame.displayWidth;
  const height = frame.displayHeight;
  if (width <= 0 || height <= 0) return false;
  const rect = frame.visibleRect;
  if (
    !rect ||
    rect.x !== 0 ||
    rect.y !== 0 ||
    rect.width !== width ||
    rect.height !== height ||
    ('rotation' in frame && frame.rotation !== 0) ||
    ('flip' in frame && frame.flip)
  )
    return false;
  if (frame.codedWidth === width && frame.codedHeight === height) return true;
  return isDefaultColorSpace(frame);
}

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
  if (frame.codedWidth === width && frame.codedHeight === height) return true;
  const space = frame.colorSpace;
  return (
    space.primaries == null &&
    space.matrix == null &&
    space.transfer == null &&
    space.fullRange === false
  );
}

function drawFrameToCanvas(
  frame: VideoFrame,
  width: number,
  height: number,
  rotation: VideoRotation
): Uint8Array {
  const { ctx: offCtx } = ensureCanvas(width, height);
  if (rotation !== 0) offCtx.setTransform(1, 0, 0, 1, 0, 0);
  const drawWidth = rotation === 90 || rotation === 270 ? height : width;
  const drawHeight = rotation === 90 || rotation === 270 ? width : height;
  try {
    if (rotation === 90) {
      offCtx.translate(width, 0);
      offCtx.rotate(Math.PI / 2);
    } else if (rotation === 180) {
      offCtx.translate(width, height);
      offCtx.rotate(Math.PI);
    } else if (rotation === 270) {
      offCtx.translate(0, height);
      offCtx.rotate(-Math.PI / 2);
    }
    offCtx.drawImage(frame, 0, 0, drawWidth, drawHeight);
  } finally {
    if (rotation !== 0) offCtx.setTransform(1, 0, 0, 1, 0, 0);
  }
  const imageData = offCtx.getImageData(0, 0, width, height);
  return new Uint8Array(
    imageData.data.buffer,
    imageData.data.byteOffset,
    imageData.data.byteLength
  );
}

let gifQuantizer: GifScalarQuantizer | null = null;
let gifPaletteUtils: GifPaletteUtils | null = null;
let gifGlobalPalette: number[][] | null = null;
let gifWasmCapacityBytes = 0;

function isValidPaletteEntry(entry: unknown): entry is number[] {
  return (
    Array.isArray(entry) &&
    entry.length === 3 &&
    entry.every((c) => typeof c === 'number' && Number.isInteger(c) && c >= 0 && c <= 255)
  );
}

function isValidGifPalette(value: unknown): value is number[][] {
  return (
    Array.isArray(value) &&
    value.length >= 1 &&
    value.length <= 256 &&
    value.every(isValidPaletteEntry)
  );
}

function isVp8Quality(value: unknown): value is 60 | 75 | 85 {
  return value === 60 || value === 75 || value === 85;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

async function handleTaggedRequest(request: Record<string, unknown>): Promise<boolean> {
  const type = request.type;
  if (typeof type !== 'string') return false;

  if (type === 'vp8-init') {
    const id = request.id;
    const module = request.module;
    const initialPages = request.initialPages;
    if (
      !isEncodeTaskId(id) ||
      !(module instanceof WebAssembly.Module) ||
      !isPositiveSafeInteger(initialPages) ||
      initialPages > 128
    ) {
      if (isEncodeTaskId(id)) {
        self.postMessage({ type: 'vp8-error', id, error: 'Invalid VP8 init request' });
      }
      return true;
    }
    try {
      vp8Encoder?.retire();
      vp8Encoder = null;
      vp8LinearCapacityBytes = 0;
      const { instantiateOwnedVp8FromModule } = await import('./owned-vp8-core');
      const compiled = { module, initialPages, sourceBytes: 0 };
      vp8Encoder = await instantiateOwnedVp8FromModule(compiled, {
        workerMode: true,
        accounting: {
          assertModuleLoad: () => undefined,
          reserve: (linear) => {
            vp8LinearCapacityBytes = linear;
          },
          observe: (actual) => {
            vp8LinearCapacityBytes = Math.max(vp8LinearCapacityBytes, actual);
          },
          release: () => {
            vp8LinearCapacityBytes = 0;
          },
        },
      });
      self.postMessage({
        type: 'vp8-init-ok',
        id,
        linearCapacityBytes: vp8LinearCapacityBytes,
      });
    } catch (err) {
      vp8Encoder?.retire();
      vp8Encoder = null;
      self.postMessage({ type: 'vp8-error', id, error: getErrorMessage(err) });
    }
    return true;
  }

  if (type === 'vp8-encode') {
    const id = request.id;
    const pixels = request.pixels;
    const recycleBuffer =
      pixels instanceof Uint8Array && pixels.buffer instanceof ArrayBuffer ? pixels.buffer : null;
    if (
      !isEncodeTaskId(id) ||
      !(pixels instanceof Uint8Array) ||
      !(pixels.buffer instanceof ArrayBuffer) ||
      !isPositiveSafeInteger(request.width) ||
      !isPositiveSafeInteger(request.height) ||
      !isPositiveSafeInteger(request.stride) ||
      !isNonNegativeSafeInteger(request.layout) ||
      request.layout > 4 ||
      !isVp8Quality(request.quality) ||
      !isPositiveSafeInteger(request.outputLimit) ||
      !isNonNegativeSafeInteger(request.externalLiveBytes) ||
      !isNonNegativeSafeInteger(request.retainedOutputBytes)
    ) {
      if (isEncodeTaskId(id)) {
        if (recycleBuffer) {
          self.postMessage(
            {
              type: 'vp8-error',
              id,
              error: 'Invalid VP8 encode request',
              recycledBuffer: recycleBuffer,
            },
            [recycleBuffer]
          );
        } else {
          self.postMessage({ type: 'vp8-error', id, error: 'Invalid VP8 encode request' });
        }
      }
      return true;
    }
    const width = request.width;
    const height = request.height;
    const stride = request.stride;
    const layout = request.layout;
    const minStride = width * (layout === 4 ? 3 : 4);
    const pixelCount = width * height;
    const inputBytes = stride * height;
    if (
      !Number.isSafeInteger(pixelCount) ||
      pixelCount > MAX_FRAME_PIXEL_COUNT ||
      stride < minStride ||
      !Number.isSafeInteger(inputBytes) ||
      pixels.byteLength < inputBytes
    ) {
      self.postMessage(
        {
          type: 'vp8-error',
          id,
          error: 'Invalid VP8 encode geometry',
          recycledBuffer: pixels.buffer,
        },
        [pixels.buffer]
      );
      return true;
    }
    if (!vp8Encoder) {
      self.postMessage(
        {
          type: 'vp8-error',
          id,
          error: 'VP8 encoder worker is not initialized',
          recycledBuffer: pixels.buffer,
        },
        [pixels.buffer]
      );
      return true;
    }
    try {
      const settings: OwnedVp8Settings = {
        width,
        height,
        stride,
        layout,
        quality: request.quality,
        outputLimit: request.outputLimit,
        externalLiveBytes: request.externalLiveBytes,
        retainedOutputBytes: request.retainedOutputBytes,
      };
      let copied: Uint8Array<ArrayBuffer> = new Uint8Array(0);
      const stats = await vp8Encoder.encode(pixels.subarray(0, inputBytes), settings, (rawVp8) => {
        copied = rawVp8.slice();
      });
      const transfer: Transferable[] = [copied.buffer];
      if (pixels.buffer !== copied.buffer) transfer.push(pixels.buffer);
      self.postMessage(
        { type: 'vp8-encoded', id, bitstream: copied, stats, recycledBuffer: pixels.buffer },
        transfer
      );
    } catch (err) {
      self.postMessage(
        { type: 'vp8-error', id, error: getErrorMessage(err), recycledBuffer: pixels.buffer },
        [pixels.buffer]
      );
    }
    return true;
  }

  if (type === 'vp8-encode-frame') {
    const id = request.id;
    const frame = request.frame;
    const rotation = isValidRotation(request.rotation) ? (request.rotation ?? 0) : null;
    if (
      !isEncodeTaskId(id) ||
      typeof VideoFrame === 'undefined' ||
      !(frame instanceof VideoFrame) ||
      !isPositiveSafeInteger(request.width) ||
      !isPositiveSafeInteger(request.height) ||
      !isVp8Quality(request.quality) ||
      rotation === null ||
      !isPositiveSafeInteger(request.outputLimit) ||
      !isNonNegativeSafeInteger(request.externalLiveBytes) ||
      !isNonNegativeSafeInteger(request.retainedOutputBytes)
    ) {
      closeVideoFrameSafe(frame);
      if (isEncodeTaskId(id)) {
        self.postMessage({ type: 'vp8-error', id, error: 'Invalid VP8 frame encode request' });
      }
      return true;
    }
    const width = request.width;
    const height = request.height;
    const pixelCount = width * height;
    const inputBytes = pixelCount * RGBA_BYTES_PER_PIXEL;
    if (
      !Number.isSafeInteger(pixelCount) ||
      pixelCount > MAX_FRAME_PIXEL_COUNT ||
      !Number.isSafeInteger(inputBytes)
    ) {
      closeVideoFrameSafe(frame);
      self.postMessage({ type: 'vp8-error', id, error: 'Invalid VP8 encode geometry' });
      return true;
    }
    if (!vp8Encoder) {
      closeVideoFrameSafe(frame);
      self.postMessage({ type: 'vp8-error', id, error: 'VP8 encoder worker is not initialized' });
      return true;
    }
    const canCopyNative =
      rotation === 0 && vp8CopyStrategy !== 'canvas' && canCopyNativeVp8Frame(frame, width, height);
    const MAX_VP8_TRANSFORM_INPUT_BYTES = 96 * 1024 * 1024;
    if (canCopyNative) {
      const candidates: ReadonlyArray<'BGRA' | 'BGRX' | 'RGBX'> =
        vp8CopyStrategy === 'BGRA' || vp8CopyStrategy === 'BGRX' || vp8CopyStrategy === 'RGBX'
          ? [vp8CopyStrategy]
          : ['BGRA', 'BGRX', 'RGBX'];
      try {
        for (const fmt of candidates) {
          const opts: VideoFrameCopyToOptions = {
            format: fmt,
            rect: { x: 0, y: 0, width, height },
            layout: [{ offset: 0, stride: width * RGBA_BYTES_PER_PIXEL }],
          };
          let expectedBytes: number;
          try {
            expectedBytes = frame.allocationSize(opts);
          } catch {
            continue;
          }
          if (expectedBytes !== inputBytes) continue;
          const settings: OwnedVp8Settings = {
            width,
            height,
            stride: width * RGBA_BYTES_PER_PIXEL,
            layout: fmt === 'RGBX' ? 2 : 3,
            quality: request.quality,
            outputLimit: request.outputLimit,
            externalLiveBytes: request.externalLiveBytes,
            retainedOutputBytes: request.retainedOutputBytes,
          };
          let copied: Uint8Array<ArrayBuffer> = new Uint8Array(0);
          const stats = await vp8Encoder.encodeWithInputWriter(
            inputBytes,
            settings,
            async (destination) => {
              let layouts: PlaneLayout[];
              try {
                layouts = await frame.copyTo(destination, opts);
              } catch {
                return false;
              }
              if (
                layouts.length !== 1 ||
                layouts[0]?.offset !== 0 ||
                layouts[0]?.stride !== width * RGBA_BYTES_PER_PIXEL
              ) {
                return false;
              }
              // Free the hardware VideoFrame before CPU VP8 encoding begins.
              closeVideoFrameSafe(frame);
              return true;
            },
            (rawVp8) => {
              copied = rawVp8.slice();
            }
          );
          if (stats !== null) {
            vp8CopyStrategy = fmt;
            self.postMessage({ type: 'vp8-encoded', id, bitstream: copied, stats }, [
              copied.buffer,
            ]);
            return true;
          }
        }
        vp8CopyStrategy = 'canvas';
      } catch (err) {
        closeVideoFrameSafe(frame);
        self.postMessage({ type: 'vp8-error', id, error: getErrorMessage(err) });
        return true;
      }
    } else if (vp8CopyStrategy !== 'canvas' && canCopyNativeVp8SourceFrame(frame)) {
      const srcW = frame.displayWidth;
      const srcH = frame.displayHeight;
      const rotSrcW = rotation === 90 || rotation === 270 ? srcH : srcW;
      const rotSrcH = rotation === 90 || rotation === 270 ? srcW : srcH;
      const srcLen = srcW * srcH * RGBA_BYTES_PER_PIXEL;
      const totalInputLen = rotation === 0 ? srcLen : inputBytes + srcLen;
      if (
        width <= rotSrcW &&
        height <= rotSrcH &&
        Number.isSafeInteger(totalInputLen) &&
        totalInputLen <= MAX_VP8_TRANSFORM_INPUT_BYTES
      ) {
        const candidates: ReadonlyArray<'BGRA' | 'BGRX' | 'RGBX'> =
          vp8CopyStrategy === 'BGRA' || vp8CopyStrategy === 'BGRX' || vp8CopyStrategy === 'RGBX'
            ? [vp8CopyStrategy]
            : ['BGRA', 'BGRX', 'RGBX'];
        try {
          for (const fmt of candidates) {
            const opts: VideoFrameCopyToOptions = {
              format: fmt,
              rect: { x: 0, y: 0, width: srcW, height: srcH },
              layout: [{ offset: 0, stride: srcW * RGBA_BYTES_PER_PIXEL }],
            };
            let expectedBytes: number;
            try {
              expectedBytes = frame.allocationSize(opts);
            } catch {
              continue;
            }
            if (expectedBytes !== srcLen) continue;
            const settings: OwnedVp8Settings = {
              width,
              height,
              stride: width * RGBA_BYTES_PER_PIXEL,
              layout: 2,
              quality: request.quality,
              outputLimit: request.outputLimit,
              externalLiveBytes: request.externalLiveBytes,
              retainedOutputBytes: request.retainedOutputBytes,
            };
            let copied: Uint8Array<ArrayBuffer> = new Uint8Array(0);
            const stats = await vp8Encoder.encodeWithInputWriter(
              totalInputLen,
              settings,
              async (destination) => {
                const target =
                  rotation === 0
                    ? destination.subarray(0, srcLen)
                    : destination.subarray(inputBytes, inputBytes + srcLen);
                let layouts: PlaneLayout[];
                try {
                  layouts = await frame.copyTo(target, opts);
                } catch {
                  return false;
                }
                if (
                  layouts.length !== 1 ||
                  layouts[0]?.offset !== 0 ||
                  layouts[0]?.stride !== srcW * RGBA_BYTES_PER_PIXEL
                ) {
                  return false;
                }
                closeVideoFrameSafe(frame);
                return true;
              },
              (rawVp8) => {
                copied = rawVp8.slice();
              },
              {
                srcWidth: srcW,
                srcHeight: srcH,
                rotation,
                swapRb: fmt !== 'RGBX',
              }
            );
            if (stats !== null) {
              vp8CopyStrategy = fmt;
              self.postMessage({ type: 'vp8-encoded', id, bitstream: copied, stats }, [
                copied.buffer,
              ]);
              return true;
            }
          }
          vp8CopyStrategy = 'canvas';
        } catch (err) {
          closeVideoFrameSafe(frame);
          self.postMessage({ type: 'vp8-error', id, error: getErrorMessage(err) });
          return true;
        }
      }
    }

    let pixelSlice: Uint8Array;
    try {
      pixelSlice = drawFrameToCanvas(frame, width, height, rotation);
    } catch (err) {
      self.postMessage({ type: 'vp8-error', id, error: getErrorMessage(err) });
      return true;
    } finally {
      closeVideoFrameSafe(frame);
    }

    try {
      const settings: OwnedVp8Settings = {
        width,
        height,
        stride: width * RGBA_BYTES_PER_PIXEL,
        layout: 2,
        quality: request.quality,
        outputLimit: request.outputLimit,
        externalLiveBytes: Math.max(request.externalLiveBytes, pixelSlice.byteLength),
        retainedOutputBytes: request.retainedOutputBytes,
      };
      let copied: Uint8Array<ArrayBuffer> = new Uint8Array(0);
      const stats = await vp8Encoder.encode(pixelSlice, settings, (rawVp8) => {
        copied = rawVp8.slice();
      });
      self.postMessage({ type: 'vp8-encoded', id, bitstream: copied, stats }, [copied.buffer]);
    } catch (err) {
      self.postMessage({ type: 'vp8-error', id, error: getErrorMessage(err) });
    }
    return true;
  }

  if (type === 'vp8-retire') {
    vp8Encoder?.retire();
    vp8Encoder = null;
    vp8LinearCapacityBytes = 0;
    vp8CopyStrategy = null;
    return true;
  }

  if (type === 'gif-init') {
    const id = request.id;
    const module = request.module;
    if (!isEncodeTaskId(id) || !(module instanceof WebAssembly.Module)) {
      if (isEncodeTaskId(id)) {
        self.postMessage({ type: 'gif-error', id, error: 'Invalid GIF init request' });
      }
      return true;
    }
    try {
      gifQuantizer = null;
      gifGlobalPalette = null;
      gifWasmCapacityBytes = 0;
      const [{ createGifScalarQuantizer }, paletteUtils] = await Promise.all([
        import('./gif-scalar-wasm'),
        import('./gif-palette-utils'),
      ]);
      gifPaletteUtils = paletteUtils;
      gifQuantizer = await createGifScalarQuantizer(
        () => undefined,
        (bytes) => {
          gifWasmCapacityBytes = bytes;
        },
        undefined,
        undefined,
        Promise.resolve(module)
      );
      self.postMessage({
        type: 'gif-init-ok',
        id,
        wasmCapacity: gifWasmCapacityBytes,
      });
    } catch (err) {
      gifQuantizer = null;
      self.postMessage({ type: 'gif-error', id, error: getErrorMessage(err) });
    }
    return true;
  }

  if (type === 'gif-global') {
    if (request.palette === null) {
      gifGlobalPalette = null;
      gifQuantizer?.setWorkerGlobalPalette?.(null);
    } else if (isValidGifPalette(request.palette)) {
      gifGlobalPalette = request.palette;
      gifQuantizer?.setWorkerGlobalPalette?.(request.palette);
    }
    return true;
  }

  if (type === 'gif-encode') {
    const id = request.id;
    const rgbaData = request.rgbaData;
    const recycleBuffer =
      rgbaData instanceof Uint8Array && rgbaData.buffer instanceof ArrayBuffer
        ? rgbaData.buffer
        : null;
    if (
      !isEncodeTaskId(id) ||
      !(rgbaData instanceof Uint8Array) ||
      !(rgbaData.buffer instanceof ArrayBuffer) ||
      !isPositiveSafeInteger(request.width) ||
      !isPositiveSafeInteger(request.height) ||
      !isPositiveSafeInteger(request.maxColors) ||
      request.maxColors > 256 ||
      !isNonNegativeSafeInteger(request.ditherStrength) ||
      request.ditherStrength > 255
    ) {
      if (isEncodeTaskId(id)) {
        if (recycleBuffer) {
          self.postMessage(
            {
              type: 'gif-error',
              id,
              error: 'Invalid GIF encode request',
              recycledBuffer: recycleBuffer,
            },
            [recycleBuffer]
          );
        } else {
          self.postMessage({ type: 'gif-error', id, error: 'Invalid GIF encode request' });
        }
      }
      return true;
    }
    const width = request.width;
    const height = request.height;
    const pixelCount = width * height;
    const exactBytes = pixelCount * RGBA_BYTES_PER_PIXEL;
    if (
      !Number.isSafeInteger(pixelCount) ||
      pixelCount > MAX_FRAME_PIXEL_COUNT ||
      !Number.isSafeInteger(exactBytes) ||
      rgbaData.byteLength < exactBytes
    ) {
      self.postMessage(
        {
          type: 'gif-error',
          id,
          error: 'Invalid GIF encode geometry',
          recycledBuffer: rgbaData.buffer,
        },
        [rgbaData.buffer]
      );
      return true;
    }
    if (!gifQuantizer) {
      self.postMessage(
        {
          type: 'gif-error',
          id,
          error: 'GIF quantizer worker is not initialized',
          recycledBuffer: rgbaData.buffer,
        },
        [rgbaData.buffer]
      );
      return true;
    }
    try {
      const utils = gifPaletteUtils;
      if (!utils) throw new Error('GIF palette utils are not initialized');
      const exactRgba = rgbaData.subarray(0, exactBytes);
      gifQuantizer.prepare(exactRgba, width, height, request.ditherStrength);
      const fast = gifQuantizer.encodeWorkerPrepared?.(
        request.maxColors,
        gifGlobalPalette?.length ?? 0
      );
      if (fast) {
        self.postMessage(
          {
            type: 'gif-encoded',
            id,
            indexed: fast.indexed,
            palette: fast.palette,
            colorHash: fast.colorHash,
            compressed: fast.compressed,
            depth: fast.depth,
            useGlobalPalette: fast.useGlobalPalette,
            wasmCapacity: gifWasmCapacityBytes,
            recycledBuffer: rgbaData.buffer,
          },
          [fast.indexed.buffer, fast.compressed.buffer, rgbaData.buffer]
        );
      } else {
        const rawPalette = gifQuantizer.quantizePrepared(request.maxColors);
        const indexed = gifQuantizer.mapPalette(exactRgba, rawPalette);
        const compact = utils.compactIndexedPalette(indexed, rawPalette);
        const useGlobalPalette =
          gifGlobalPalette !== null &&
          utils.remapToGifGlobalPalette(indexed, compact.palette, gifGlobalPalette);
        const activePalette = useGlobalPalette ? gifGlobalPalette! : compact.palette;
        const depth = utils.gifColorDepth(activePalette.length);
        const compressed = gifQuantizer.compress(indexed, depth).slice();
        self.postMessage(
          {
            type: 'gif-encoded',
            id,
            indexed,
            palette: compact.palette,
            colorHash: compact.colorHash,
            compressed,
            depth,
            useGlobalPalette,
            wasmCapacity: gifWasmCapacityBytes,
            recycledBuffer: rgbaData.buffer,
          },
          [indexed.buffer, compressed.buffer, rgbaData.buffer]
        );
      }
    } catch (err) {
      self.postMessage(
        { type: 'gif-error', id, error: getErrorMessage(err), recycledBuffer: rgbaData.buffer },
        [rgbaData.buffer]
      );
    }
    return true;
  }

  if (type === 'gif-encode-frame') {
    const id = request.id;
    const frame = request.frame;
    const rotation = isValidRotation(request.rotation) ? (request.rotation ?? 0) : null;
    if (
      !isEncodeTaskId(id) ||
      typeof VideoFrame === 'undefined' ||
      !(frame instanceof VideoFrame) ||
      !isPositiveSafeInteger(request.width) ||
      !isPositiveSafeInteger(request.height) ||
      !isPositiveSafeInteger(request.maxColors) ||
      request.maxColors > 256 ||
      !isNonNegativeSafeInteger(request.ditherStrength) ||
      request.ditherStrength > 255 ||
      rotation === null
    ) {
      closeVideoFrameSafe(frame);
      if (isEncodeTaskId(id)) {
        self.postMessage({ type: 'gif-error', id, error: 'Invalid GIF frame encode request' });
      }
      return true;
    }
    const width = request.width;
    const height = request.height;
    const pixelCount = width * height;
    const exactBytes = pixelCount * RGBA_BYTES_PER_PIXEL;
    if (
      !Number.isSafeInteger(pixelCount) ||
      pixelCount > MAX_FRAME_PIXEL_COUNT ||
      !Number.isSafeInteger(exactBytes)
    ) {
      closeVideoFrameSafe(frame);
      self.postMessage({ type: 'gif-error', id, error: 'Invalid GIF encode geometry' });
      return true;
    }
    if (!gifQuantizer || !gifPaletteUtils) {
      closeVideoFrameSafe(frame);
      self.postMessage({
        type: 'gif-error',
        id,
        error: 'GIF quantizer worker is not initialized',
      });
      return true;
    }
    let exactRgba: Uint8Array;
    try {
      let prepared: Uint8Array | null = null;
      if (rotation === 0 && canReadGifFrame(frame, width, height)) {
        prepared =
          (await gifQuantizer.prepareNative?.(
            frame,
            width,
            height,
            request.ditherStrength,
            true
          )) ?? null;
      } else if (canReadGifSourceFrame(frame)) {
        prepared =
          (await gifQuantizer.prepareNativeTransform?.(
            frame,
            width,
            height,
            rotation,
            request.ditherStrength,
            true
          )) ?? null;
      }
      if (prepared) {
        exactRgba = prepared;
      } else {
        const canvasRgba = drawFrameToCanvas(frame, width, height, rotation);
        gifQuantizer.prepare(canvasRgba, width, height, request.ditherStrength);
        exactRgba = canvasRgba;
      }
    } catch (err) {
      self.postMessage({ type: 'gif-error', id, error: getErrorMessage(err) });
      return true;
    } finally {
      closeVideoFrameSafe(frame);
    }
    try {
      const utils = gifPaletteUtils;
      const fast = gifQuantizer.encodeWorkerPrepared?.(
        request.maxColors,
        gifGlobalPalette?.length ?? 0
      );
      if (fast) {
        self.postMessage(
          {
            type: 'gif-encoded',
            id,
            indexed: fast.indexed,
            palette: fast.palette,
            colorHash: fast.colorHash,
            compressed: fast.compressed,
            depth: fast.depth,
            useGlobalPalette: fast.useGlobalPalette,
            wasmCapacity: gifWasmCapacityBytes,
          },
          [fast.indexed.buffer, fast.compressed.buffer]
        );
      } else {
        const rawPalette = gifQuantizer.quantizePrepared(request.maxColors);
        const indexed = gifQuantizer.mapPalette(exactRgba, rawPalette);
        const compact = utils.compactIndexedPalette(indexed, rawPalette);
        const useGlobalPalette =
          gifGlobalPalette !== null &&
          utils.remapToGifGlobalPalette(indexed, compact.palette, gifGlobalPalette);
        const activePalette = useGlobalPalette ? gifGlobalPalette! : compact.palette;
        const depth = utils.gifColorDepth(activePalette.length);
        const compressed = gifQuantizer.compress(indexed, depth).slice();
        self.postMessage(
          {
            type: 'gif-encoded',
            id,
            indexed,
            palette: compact.palette,
            colorHash: compact.colorHash,
            compressed,
            depth,
            useGlobalPalette,
            wasmCapacity: gifWasmCapacityBytes,
          },
          [indexed.buffer, compressed.buffer]
        );
      }
    } catch (err) {
      self.postMessage({ type: 'gif-error', id, error: getErrorMessage(err) });
    }
    return true;
  }

  if (type === 'gif-retire') {
    gifQuantizer = null;
    gifPaletteUtils = null;
    gifGlobalPalette = null;
    gifWasmCapacityBytes = 0;
    return true;
  }

  return false;
}

// ─── Message Handler ───────────────────────────────────────────────

self.onmessage = async (event: MessageEvent) => {
  // Dedicated Worker messages arrive through the worker's private channel with
  // a null source. Reject any cross-context source before reading its payload.
  if (event.source !== null && event.source !== self) {
    if (isRecord(event.data)) closeVideoFrameSafe(event.data.frame);
    return;
  }

  const request = event.data;
  if (isRecord(request) && (await handleTaggedRequest(request))) {
    return;
  }
  if (isRecord(request) && 'frame' in request) {
    if (!isDirectFrameRequest(request)) {
      closeVideoFrameSafe(request.frame);
      if (isEncodeTaskId(request.id)) {
        self.postMessage({ id: request.id, error: 'Invalid WebP encode request' });
      }
      return;
    }
    try {
      const result = await handleDirectFrameEncode(request);
      self.postMessage(result, [result.bitstream.buffer]);
    } catch (err) {
      const message = getErrorMessage(err);
      self.postMessage({ id: request.id, error: message });
    }
    return;
  }

  if (!isEncodeRequest(request)) {
    if (isRecord(request) && isEncodeTaskId(request.id)) {
      self.postMessage({ id: request.id, error: 'Invalid WebP encode request' });
    }
    return;
  }

  try {
    const result = await handleEncode(request);
    self.postMessage(result, [result.bitstream.buffer]);
  } catch (err) {
    const message = getErrorMessage(err);
    self.postMessage({ id: request.id, error: message });
  }
};
