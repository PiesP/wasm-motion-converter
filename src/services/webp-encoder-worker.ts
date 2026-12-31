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

// ─── Message Handler ───────────────────────────────────────────────

self.onmessage = async (event: MessageEvent) => {
  // Dedicated Worker messages arrive through the worker's private channel with
  // a null source. Reject any cross-context source before reading its payload.
  if (event.source !== null && event.source !== self) {
    if (isRecord(event.data)) closeVideoFrameSafe(event.data.frame);
    return;
  }

  const request = event.data;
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
