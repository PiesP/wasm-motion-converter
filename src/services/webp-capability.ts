// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { extractCanvasWebp, validateVp8Frame } from './webp-bitstream';

const capabilityCache = new WeakMap<
  typeof OffscreenCanvas,
  WeakMap<OffscreenCanvas['convertToBlob'], Map<number, boolean>>
>();

function readCachedCapability(
  ctor: typeof OffscreenCanvas,
  convertToBlob: OffscreenCanvas['convertToBlob'],
  quality: number
): boolean | undefined {
  return capabilityCache.get(ctor)?.get(convertToBlob)?.get(quality);
}

function writeCachedCapability(
  ctor: typeof OffscreenCanvas,
  convertToBlob: OffscreenCanvas['convertToBlob'],
  quality: number,
  result: boolean
): void {
  let byConvert = capabilityCache.get(ctor);
  if (!byConvert) {
    byConvert = new WeakMap();
    capabilityCache.set(ctor, byConvert);
  }
  let byQuality = byConvert.get(convertToBlob);
  if (!byQuality) {
    byQuality = new Map();
    byConvert.set(convertToBlob, byQuality);
  }
  byQuality.set(quality, result);
}

/** Confirm that Canvas WebP produces the opaque VP8 keyframes required by ANMF. */
export async function probeCanvasWebpCapability(quality: number): Promise<boolean> {
  if (typeof OffscreenCanvas === 'undefined') return false;
  const ctor = OffscreenCanvas;
  const convertToBlob = ctor.prototype?.convertToBlob;
  if (typeof convertToBlob !== 'function') return false;
  const cached = readCachedCapability(ctor, convertToBlob, quality);
  if (cached !== undefined) return cached;
  try {
    const canvas = new ctor(2, 2);
    const context = canvas.getContext('2d');
    if (!context) {
      writeCachedCapability(ctor, convertToBlob, quality, false);
      return false;
    }
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, 2, 2);
    const blob = await canvas.convertToBlob({ type: 'image/webp', quality });
    if (blob.type !== 'image/webp' || blob.size === 0) {
      writeCachedCapability(ctor, convertToBlob, quality, false);
      return false;
    }
    validateVp8Frame(extractCanvasWebp(new Uint8Array(await blob.arrayBuffer())).bitstream, 2, 2);
    writeCachedCapability(ctor, convertToBlob, quality, true);
    return true;
  } catch {
    writeCachedCapability(ctor, convertToBlob, quality, false);
    return false;
  }
}
