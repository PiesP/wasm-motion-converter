// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { compileGifScalarModule } from './gif-scalar-wasm';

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

const PAGE_BYTES = 65_536;
const MAX_MOTION_LINEAR_BYTES = 48 * 1024 * 1024;
const TILE_COUNT = 256;
const CHANNELS = 3;
const OUT_LEN = TILE_COUNT * CHANNELS;

// Byte offsets inside MotionOut (18,688 bytes total, zero padding):
const OFF_SUMS = 0; // [u32; 768] = 3,072 B
const OFF_COUNTS = 3072; // [u32; 256] = 1,024 B
const OFF_H_MOMENTS = 4096; // [f64; 768] = 6,144 B
const OFF_V_MOMENTS = 10240; // [f64; 768] = 6,144 B
const OFF_MEANS = 16384; // [u8; 768]  = 768 B
const OFF_MINIMA = 17152; // [u8; 768]  = 768 B
const OFF_MAXIMA = 17920; // [u8; 768]  = 768 B
const MOTION_OUT_BYTES = 18688;

interface MotionWasmExports {
  memory: WebAssembly.Memory;
  input_ptr(): number;
  motion_output_ptr(): number;
  compute_motion(width: number, height: number, stride: number): number;
}

interface MotionSimdInstance {
  exports: MotionWasmExports;
  inputPtr: number;
  outputPtr: number;
}

let activeInstance: MotionSimdInstance | null = null;
let activeRefCount = 0;
let cachedModule: WebAssembly.Module | null = null;
let testOverride: MotionSimdInstance | null | undefined = undefined;

function instantiateMotionModule(module: WebAssembly.Module): MotionSimdInstance | null {
  try {
    const instance = new WebAssembly.Instance(module, {});
    const exports = instance.exports as Partial<MotionWasmExports>;
    if (
      !(exports.memory instanceof WebAssembly.Memory) ||
      !(exports.memory.buffer instanceof ArrayBuffer) ||
      typeof exports.input_ptr !== 'function' ||
      typeof exports.motion_output_ptr !== 'function' ||
      typeof exports.compute_motion !== 'function'
    ) {
      return null;
    }
    const wasm = exports as MotionWasmExports;
    const inputPtr = wasm.input_ptr();
    const outputPtr = wasm.motion_output_ptr();
    if (
      !Number.isSafeInteger(inputPtr) ||
      !Number.isSafeInteger(outputPtr) ||
      inputPtr <= 0 ||
      outputPtr < 0 ||
      outputPtr + MOTION_OUT_BYTES > inputPtr ||
      outputPtr + MOTION_OUT_BYTES > wasm.memory.buffer.byteLength
    ) {
      return null;
    }
    return { exports: wasm, inputPtr, outputPtr };
  } catch {
    return null;
  }
}

export function installMotionSimdModuleForTest(module: WebAssembly.Module | null): void {
  if (module === null) {
    testOverride = null;
    return;
  }
  testOverride = instantiateMotionModule(module);
}

export function resetMotionSimdForTest(): void {
  testOverride = undefined;
  activeInstance = null;
  activeRefCount = 0;
  cachedModule = null;
}

export async function prepareMotionSimd(
  signal?: AbortSignal,
  precompiledModule?: Promise<WebAssembly.Module>
): Promise<boolean> {
  if (testOverride !== undefined) {
    return testOverride !== null;
  }
  if (activeInstance) {
    activeRefCount++;
    return true;
  }
  try {
    const module = cachedModule ?? (await (precompiledModule ?? compileGifScalarModule(signal)));
    if (signal?.aborted) return false;
    cachedModule = module;
    const instantiated = instantiateMotionModule(module);
    if (!instantiated) return false;
    activeInstance = instantiated;
    activeRefCount = 1;
    return true;
  } catch {
    return false;
  }
}

export function releaseMotionSimd(): void {
  if (testOverride !== undefined) return;
  if (activeRefCount > 0) activeRefCount--;
  if (activeRefCount === 0) {
    activeInstance = null;
  }
}

export function tryComputeMotionSignatureWasm(
  pixelData: Uint8Array,
  width: number,
  height: number,
  pixelStride: 3 | 4
): MotionSignature | null {
  const inst = testOverride !== undefined ? testOverride : activeInstance;
  if (!inst) return null;
  const byteLen = width * height * pixelStride;
  if (
    !Number.isSafeInteger(byteLen) ||
    byteLen <= 0 ||
    pixelData.byteLength < byteLen ||
    pixelData.buffer === inst.exports.memory.buffer
  ) {
    return null;
  }
  try {
    const needed = inst.inputPtr + byteLen;
    if (!Number.isSafeInteger(needed) || needed > MAX_MOTION_LINEAR_BYTES) {
      return null;
    }
    const currentBytes = inst.exports.memory.buffer.byteLength;
    if (needed > currentBytes) {
      const growPages = Math.ceil((needed - currentBytes) / PAGE_BYTES);
      inst.exports.memory.grow(growPages);
    }
    const buf = inst.exports.memory.buffer;
    if (needed > buf.byteLength || inst.outputPtr + MOTION_OUT_BYTES > buf.byteLength) {
      return null;
    }
    new Uint8Array(buf, inst.inputPtr, byteLen).set(pixelData.subarray(0, byteLen));
    const status = inst.exports.compute_motion(width, height, pixelStride);
    if (status !== 0) return null;

    const outBuf = inst.exports.memory.buffer;
    const base = inst.outputPtr;
    // Copy the contiguous 18,688-byte MotionOut struct in a single allocation.
    const snapshot = new Uint8Array(outBuf, base, MOTION_OUT_BYTES).slice().buffer;
    const colorSums = new Uint32Array(snapshot, OFF_SUMS, OUT_LEN);
    const counts = new Uint32Array(snapshot, OFF_COUNTS, TILE_COUNT);
    const horizontalMoments = new Float64Array(snapshot, OFF_H_MOMENTS, OUT_LEN);
    const verticalMoments = new Float64Array(snapshot, OFF_V_MOMENTS, OUT_LEN);
    const means = new Uint8Array(snapshot, OFF_MEANS, OUT_LEN);
    const minima = new Uint8Array(snapshot, OFF_MINIMA, OUT_LEN);
    const maxima = new Uint8Array(snapshot, OFF_MAXIMA, OUT_LEN);

    return {
      width,
      height,
      means,
      colorSums,
      minima,
      maxima,
      counts,
      horizontalMoments,
      verticalMoments,
    };
  } catch {
    return null;
  }
}
