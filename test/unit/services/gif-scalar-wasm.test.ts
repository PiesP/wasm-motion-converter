// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { readFileSync } from 'node:fs';

import { ConversionMemoryLimitError } from '@services/conversion-memory-limit-error';
import { OwnedGifWriter } from '@services/gif-owned-writer';
import {
  compileGifScalarModule,
  createGifScalarQuantizer,
  GifScalarAbiError,
  GifScalarLoadError,
  GifScalarMemoryError,
} from '@services/gif-scalar-wasm';
import { applyPalette as referenceApplyPalette, GIFEncoder as referenceGifEncoder } from 'gifenc';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

const wasmPath = new URL('../../../src/services/gif-scalar-quantizer.wasm', import.meta.url);
const wasmBytes = readFileSync(wasmPath);

function rgba(colors: Array<[number, number, number, number]>): Uint8Array {
  return Uint8Array.from(colors.flat());
}

function instantiate(): {
  memory: WebAssembly.Memory;
  abi_version(): number;
  input_ptr(): number;
  reserve_input(length: number): number;
  prepare_rgba(length: number, width: number, height: number, strength: number): number;
  palette_ptr(): number;
  quantize(length: number, colors: number): number;
  indices_ptr(): number;
  map_palette(length: number, colors: number): number;
  lzw_bound(pixels: number): number;
  lzw_output_ptr(): number;
  lzw_encode(pixels: number, depth: number, capacity: number): number;
  retained_layout_end(length: number): number;
  enable_retained(length: number): number;
  map_retained(length: number, colors: number): number;
  promote_retained(handle: number): number;
  retained_result_ptr(): number;
  release_retained(handle: number): number;
  retained_palette_len(handle: number): number;
  retained_hash(handle: number): number;
  retained_palette_ptr(handle: number): number;
  same_retained_pixels(first: number, second: number): number;
  capture_global_palette(handle: number): number;
  remap_retained_global(handle: number): number;
  lzw_encode_retained(handle: number, depth: number, capacity: number): number;
} {
  const module = new WebAssembly.Module(wasmBytes);
  expect(WebAssembly.Module.imports(module)).toEqual([]);
  return new WebAssembly.Instance(module, {}).exports as ReturnType<typeof instantiate>;
}

function runMapped(input: Uint8Array, palette: number[][], wasm = instantiate()): Uint8Array {
  const pointer = wasm.input_ptr();
  const end = pointer + input.byteLength;
  if (end > wasm.memory.buffer.byteLength) {
    wasm.memory.grow(Math.ceil((end - wasm.memory.buffer.byteLength) / 65_536));
  }
  expect(wasm.reserve_input(input.byteLength)).toBe(0);
  new Uint8Array(wasm.memory.buffer, pointer, input.byteLength).set(input);
  const paletteBytes = new Uint8Array(wasm.memory.buffer, wasm.palette_ptr(), palette.length * 3);
  paletteBytes.set(palette.flat());
  expect(wasm.map_palette(input.byteLength, palette.length)).toBe(input.byteLength / 4);
  return new Uint8Array(wasm.memory.buffer, wasm.indices_ptr(), input.byteLength / 4).slice();
}

function retainedHandle(wasm: ReturnType<typeof instantiate>, status: number): number {
  const record = new DataView(wasm.memory.buffer, wasm.retained_result_ptr(), 8);
  expect(record.getInt32(0, true)).toBe(status);
  if (status !== 0) {
    expect(record.getUint32(4, true)).toBe(0);
    return 0;
  }
  const handle = record.getUint32(4, true);
  expect(handle).toBeGreaterThan(0);
  return handle;
}

function referenceImageData(indices: Uint8Array, depth: number): Uint8Array {
  const palette = Array.from({ length: 1 << depth }, (_, index) => [index, index, index]);
  const encoder = referenceGifEncoder({ auto: true });
  encoder.writeFrame(indices, indices.length, 1, {
    palette,
    colorDepth: depth,
    repeat: 0,
    delay: 20,
  });
  encoder.finish();
  // GIF89a + screen descriptor + global table + NETSCAPE + GCE + image descriptor.
  const imageDataOffset = 6 + 7 + palette.length * 3 + 19 + 8 + 10;
  return encoder.bytes().subarray(imageDataOffset, -1);
}

function runLzw(indices: Uint8Array, depth: number, wasm = instantiate()): Uint8Array {
  const inputBytes = indices.byteLength * 4;
  const minimum = wasm.input_ptr() + inputBytes;
  if (minimum > wasm.memory.buffer.byteLength) {
    wasm.memory.grow(Math.ceil((minimum - wasm.memory.buffer.byteLength) / 65_536));
  }
  expect(wasm.reserve_input(inputBytes)).toBe(0);
  new Uint8Array(wasm.memory.buffer, wasm.indices_ptr(), indices.byteLength).set(indices);
  const bound = wasm.lzw_bound(indices.byteLength);
  expect(bound).toBeGreaterThan(0);
  const end = wasm.lzw_output_ptr() + bound;
  if (end > wasm.memory.buffer.byteLength) {
    wasm.memory.grow(Math.ceil((end - wasm.memory.buffer.byteLength) / 65_536));
  }
  const length = wasm.lzw_encode(indices.byteLength, depth, bound);
  expect(length).toBeGreaterThan(0);
  expect(length).toBeLessThanOrEqual(bound);
  return new Uint8Array(wasm.memory.buffer, wasm.lzw_output_ptr(), length).slice();
}

function runCompiled(input: Uint8Array, colors: number, wasm = instantiate()): number[][] {
  const start = wasm.input_ptr();
  const required = start + input.byteLength;
  const before = wasm.memory.buffer.byteLength;
  if (required > before) wasm.memory.grow(Math.ceil((required - before) / 65_536));
  expect(wasm.reserve_input(input.byteLength)).toBe(0);
  new Uint8Array(wasm.memory.buffer, start, input.byteLength).set(input);
  const capacity = wasm.memory.buffer.byteLength;
  const count = wasm.quantize(input.byteLength, colors);
  expect(count).toBeGreaterThan(0);
  expect(wasm.memory.buffer.byteLength).toBe(capacity);
  const output = new Uint8Array(wasm.memory.buffer, wasm.palette_ptr(), count * 3);
  return Array.from({ length: count }, (_, index) =>
    Array.from(output.subarray(index * 3, index * 3 + 3))
  );
}

afterEach(() => vi.unstubAllGlobals());

describe('compiled GIF WASM and gifenc 1.0.3', () => {
  it('compacts first-occurrence RGB, protects pending indexes, and rejects stale handles', () => {
    const wasm = instantiate();
    const first = rgba([
      [255, 0, 0, 255],
      [0, 0, 255, 255],
      [255, 0, 0, 255],
      [0, 0, 255, 255],
    ]);
    const second = rgba([
      [0, 0, 255, 255],
      [255, 0, 0, 255],
      [0, 0, 255, 255],
      [255, 0, 0, 255],
    ]);
    const length = first.length;
    expect(wasm.retained_layout_end(length)).toBe(
      wasm.input_ptr() + Math.max(length, length / 4 + wasm.lzw_bound(length / 4)) + length / 2
    );
    expect(wasm.enable_retained(length)).toBe(0);
    const map = (input: Uint8Array, palette: number[][]) => {
      expect(wasm.reserve_input(length)).toBe(0);
      new Uint8Array(wasm.memory.buffer, wasm.input_ptr(), length).set(input);
      new Uint8Array(wasm.memory.buffer, wasm.palette_ptr(), palette.length * 3).set(
        palette.flat()
      );
      return retainedHandle(wasm, wasm.map_retained(length, palette.length));
    };
    const transient = map(first, [
      [255, 0, 0],
      [0, 0, 255],
      [255, 0, 0],
    ]);
    expect(transient).toBeGreaterThan(0);
    expect(wasm.retained_palette_len(transient)).toBe(2);
    expect(new Uint8Array(wasm.memory.buffer, wasm.retained_palette_ptr(transient), 6)).toEqual(
      Uint8Array.of(255, 0, 0, 0, 0, 255)
    );
    expect(new Uint8Array(wasm.memory.buffer, wasm.input_ptr(), 4)).toEqual(
      Uint8Array.of(0, 1, 0, 1)
    );
    const pending = retainedHandle(wasm, wasm.promote_retained(transient));
    expect(pending).toBeGreaterThan(0);
    const staleStatus = wasm.promote_retained(transient);
    expect(staleStatus).toBe(-1);
    retainedHandle(wasm, staleStatus);
    expect(wasm.retained_palette_len(transient)).toBe(-1);
    expect(wasm.capture_global_palette(pending)).toBe(0);
    const next = map(second, [
      [0, 0, 255],
      [255, 0, 0],
    ]);
    const candidateBeforeCompression = new Uint8Array(
      wasm.memory.buffer,
      wasm.input_ptr(),
      4
    ).slice();
    expect(wasm.same_retained_pixels(pending, next)).toBe(0);
    const bound = wasm.lzw_bound(4);
    expect(wasm.lzw_encode_retained(pending, 2, bound + 1)).toBe(-1);
    const encodedLength = wasm.lzw_encode_retained(pending, 2, bound);
    expect(encodedLength).toBeGreaterThan(0);
    expect(new Uint8Array(wasm.memory.buffer, wasm.lzw_output_ptr(), encodedLength)).toEqual(
      referenceImageData(Uint8Array.of(0, 1, 0, 1), 2)
    );
    expect(new Uint8Array(wasm.memory.buffer, wasm.input_ptr(), 4)).toEqual(
      candidateBeforeCompression
    );
    const successor = retainedHandle(wasm, wasm.promote_retained(next));
    expect(wasm.remap_retained_global(successor)).toBe(1);
    expect(wasm.release_retained(pending)).toBe(0);
    expect(wasm.lzw_encode_retained(pending, 2, bound)).toBe(-1);
    const duplicate = map(second, [
      [0, 0, 255],
      [255, 0, 0],
    ]);
    expect(wasm.same_retained_pixels(successor, duplicate)).toBe(1);
    expect(wasm.release_retained(duplicate)).toBe(0);
    expect(wasm.release_retained(successor)).toBe(0);
  });

  it('keeps index 255 and the expanded hash across histogram and LZW scratch reuse', () => {
    const wasm = instantiate();
    const colors = Array.from({ length: 256 }, (_, i) => [i & 248, (i & 7) << 3, 0]);
    const indices = Uint8Array.from([...colors.keys(), 255, 0, 255]);
    const input = Uint8Array.from(Array.from(indices).flatMap((i) => [...colors[i]!, 255]));
    const expectedHash = indices.reduce((hash, i) => {
      const [r, g] = colors[i]!;
      return Math.imul(hash ^ ((r! << 16) | (g! << 8)), 0x01000193);
    }, 0x811c9dc5);
    const length = input.length;
    expect(wasm.enable_retained(length)).toBe(0);
    for (let frame = 0; frame < 2; frame++) {
      expect(wasm.reserve_input(length)).toBe(0);
      new Uint8Array(wasm.memory.buffer, wasm.input_ptr(), length).set(input);
      expect(wasm.quantize(length, 256)).toBe(256);
      const current = retainedHandle(wasm, wasm.map_retained(length, 256));
      expect(wasm.retained_palette_len(current)).toBe(256);
      expect(wasm.retained_hash(current)).toBe(expectedHash);
      expect(new Uint8Array(wasm.memory.buffer, wasm.indices_ptr(), indices.length)).toEqual(
        indices
      );
      const retained = retainedHandle(wasm, wasm.promote_retained(current));
      const size = wasm.lzw_encode_retained(retained, 8, wasm.lzw_bound(indices.length));
      expect(size).toBeGreaterThan(0);
      expect(new Uint8Array(wasm.memory.buffer, wasm.lzw_output_ptr(), size)).toEqual(
        referenceImageData(indices, 8)
      );
      expect(wasm.release_retained(retained)).toBe(0);
    }
  });

  it('prepares exact Bayer RGBA in its admitted arena across strengths, geometry and reuse', () => {
    const wasm = instantiate();
    expect(wasm.abi_version()).toBe(3);
    const bayer = [
      0, 32, 8, 40, 2, 34, 10, 42, 48, 16, 56, 24, 50, 18, 58, 26, 12, 44, 4, 36, 14, 46, 6, 38, 60,
      28, 52, 20, 62, 30, 54, 22, 3, 35, 11, 43, 1, 33, 9, 41, 51, 19, 59, 27, 49, 17, 57, 25, 15,
      47, 7, 39, 13, 45, 5, 37, 63, 31, 55, 23, 61, 29, 53, 21,
    ];
    for (const [width, height, strength] of [
      [1, 1, 0],
      [8, 8, 8],
      [17, 13, 12],
      [9, 2, 255],
      [17, 13, 8],
    ]) {
      const input = new Uint8Array(width! * height! * 4);
      for (let pixel = 0; pixel < width! * height!; pixel++) {
        input.set([pixel & 255, 255 - (pixel & 255), (pixel * 17) & 255, pixel & 1], pixel * 4);
      }
      const expected = input.slice();
      for (let y = 0; y < height!; y++) {
        for (let x = 0; x < width!; x++) {
          const threshold = (((bayer[(y & 7) * 8 + (x & 7)]! - 32) * strength!) / 64) | 0;
          const offset = (y * width! + x) * 4;
          for (let channel = 0; channel < 3; channel++) {
            expected[offset + channel] = Math.max(
              0,
              Math.min(255, expected[offset + channel]! + threshold)
            );
          }
        }
      }
      const pointer = wasm.input_ptr();
      const end = pointer + input.byteLength;
      if (end > wasm.memory.buffer.byteLength) {
        wasm.memory.grow(Math.ceil((end - wasm.memory.buffer.byteLength) / 65_536));
      }
      expect(wasm.reserve_input(input.byteLength)).toBe(0);
      new Uint8Array(wasm.memory.buffer, pointer, input.byteLength).set(input);
      expect(wasm.prepare_rgba(input.byteLength, width!, height!, strength!)).toBe(0);
      expect(new Uint8Array(wasm.memory.buffer, pointer, input.byteLength)).toEqual(expected);
      expect(wasm.prepare_rgba(input.byteLength, width!, height!, strength!)).toBe(-1);
      const count = wasm.quantize(input.byteLength, 16);
      expect(count).toBeGreaterThan(0);
      const palette = Array.from({ length: count }, (_, index) =>
        Array.from(new Uint8Array(wasm.memory.buffer, wasm.palette_ptr() + index * 3, 3))
      );
      expect(palette).toEqual(runCompiled(expected, 16));
    }
    expect(wasm.prepare_rgba(4, 1, 1, 8)).toBe(-1);
    expect(wasm.reserve_input(4)).toBe(0);
    expect(wasm.prepare_rgba(4, 2, 1, 8)).toBe(-1);
    expect(wasm.prepare_rgba(4, 1, 1, 256)).toBe(-1);
    expect(wasm.prepare_rgba(4, 0xffff_ffff, 2, 8)).toBe(-1);
  });
  it('ranks tied RGB distances across all SIMD group tails and all palette lengths', () => {
    const wasm = instantiate();
    const input = rgba([
      [100, 100, 100, 255],
      [103, 103, 103, 255],
      [255, 255, 255, 255],
      [0, 0, 0, 255],
    ]);
    for (let count = 1; count <= 256; count++) {
      const palette = Array.from({ length: count }, () => [212, 213, 214]);
      palette[0] = [101, 100, 100];
      palette[count - 1] = [100, 100, 99];
      const mapped = runMapped(input, palette, wasm);
      expect(mapped[0]).toBe(count - 1);
      expect(mapped[1]).toBe(count - 1);
      expect(mapped).toEqual(referenceApplyPalette(input, palette, 'rgb565'));
    }
  });

  it('preserves exact RGB555 centroids and the full histogram fallback across the sparse limit', () => {
    const wasm = instantiate();
    for (const pixels of [32768, 32769, 32767, 32768]) {
      const input = new Uint8Array(pixels * 4);
      for (let at = 0; at < input.length; at += 4) {
        input.set((at & 4) === 0 ? [12, 11, 9, 255] : [8, 15, 8, 255], at);
      }
      input.set([0, 0, 0, 255], input.length - 4);
      expect(runCompiled(input, 2, wasm)).toEqual([
        [0, 0, 0],
        [10, 13, 9],
      ]);
      input.set([255, 255, 255, 255], input.length - 8);
      expect(runCompiled(input, 2, wasm)).toEqual([
        [12, 11, 9],
        [8, 15, 8],
      ]);
    }
  });

  it('retains a long leading run when the suffix changes the rounded mean or uses a new bin', () => {
    const wasm = instantiate();
    const pixels = 32_771;
    const input = new Uint8Array(4 * pixels).fill(255);
    expect(runCompiled(input, 2, wasm)).toEqual([[255, 255, 255]]);
    input.set([0, 0, 0, 255], input.length - 8);
    expect(runCompiled(input, 2, wasm)).toEqual([
      [0, 0, 0],
      [255, 255, 255],
    ]);
    for (let i = 16_385; i < pixels; i++) input.set([1, 3, 5, 0], 4 * i);
    expect(runCompiled(input, 1, wasm)).toEqual([[128, 129, 130]]);
  });

  it('maps a single palette entry without changing the tail or losing the expanded color hash', () => {
    const wasm = instantiate();
    const input = rgba([
      [1, 2, 3, 4],
      [254, 250, 0, 255],
      [17, 22, 30, 0],
    ]);
    const palette = [[19, 71, 113]];
    expect(runMapped(input, palette, wasm)).toEqual(Uint8Array.of(0, 0, 0));
    expect(new Uint8Array(wasm.memory.buffer, wasm.input_ptr() + 3, input.length - 3)).toEqual(
      input.slice(3)
    );

    const retained = instantiate();
    expect(retained.enable_retained(input.length)).toBe(0);
    expect(retained.reserve_input(input.length)).toBe(0);
    const memory = new Uint8Array(retained.memory.buffer);
    memory.set(input, retained.input_ptr());
    memory.set(palette.flat(), retained.palette_ptr());
    const handle = retainedHandle(retained, retained.map_retained(input.length, 1));
    let expected = 0x811c9dc5;
    for (let i = 0; i < input.length / 4; i++) {
      expected = Math.imul(expected ^ 0x134771, 0x01000193);
    }
    expect(retained.retained_hash(handle)).toBe(expected);
    expect(retained.retained_palette_len(handle)).toBe(1);
    expect(
      memory.slice(retained.retained_palette_ptr(handle), retained.retained_palette_ptr(handle) + 3)
    ).toEqual(Uint8Array.from(palette.flat()));
    expect(memory.slice(retained.input_ptr(), retained.input_ptr() + input.length)).toEqual(
      Uint8Array.of(0, 0, 0, ...input.slice(3))
    );
    expect(retained.release_retained(handle)).toBe(0);
  });

  it('preserves five-bit mapping cells, first-pixel caching, and last-index distance ties', () => {
    const palette = [
      [0, 0, 0],
      [8, 0, 0],
      [0, 8, 0],
      [8, 8, 0],
    ];
    const cases = [
      rgba([
        [0, 0, 0, 0],
        [7, 0, 0, 255],
        [0, 3, 0, 255],
        [0, 4, 0, 255],
        [8, 8, 0, 255],
      ]),
      rgba([
        [4, 4, 0, 255],
        [0, 7, 0, 255],
        [0, 0, 0, 255],
        [8, 0, 0, 255],
      ]),
    ];
    const wasm = instantiate();
    for (const input of cases) {
      expect(runMapped(input, palette, wasm)).toEqual(
        referenceApplyPalette(input, palette, 'rgb565')
      );
    }
    const firstSeven = rgba([
      [7, 0, 0, 255],
      [0, 0, 0, 255],
    ]);
    expect(runMapped(firstSeven, palette, wasm)).toEqual(
      referenceApplyPalette(firstSeven, palette, 'rgb565')
    );
    expect([...runMapped(firstSeven, palette, wasm)]).toEqual([1, 1]);
  });

  it('matches indexed pixels after the compiled quantizer and resets between repeated frames', () => {
    const wasm = instantiate();
    for (const colors of [64, 128, 256]) {
      const input = rgba(
        Array.from({ length: 129 }, (_, index) => [
          (index * 13) & 255,
          (index * 31) & 255,
          (index * 47) & 255,
          index & 255,
        ])
      );
      const palette = runCompiled(input, colors, wasm);
      // runCompiled has copied the input into the same conversion-owned module.
      const mapped = new Uint8Array(wasm.memory.buffer, wasm.indices_ptr(), input.length / 4);
      expect(wasm.map_palette(input.length, palette.length)).toBe(input.length / 4);
      expect(mapped.slice()).toEqual(referenceApplyPalette(input, palette, 'rgb565'));
      expect(
        runMapped(
          rgba([[255, 0, 0, 255]]),
          [
            [0, 0, 0],
            [255, 0, 0],
          ],
          wasm
        )
      ).toEqual(Uint8Array.of(1));
    }
  });

  it('matches gifenc LZW image blocks at code-width, dictionary-reset and 254-byte boundaries', () => {
    const sizes = [1, 2, 13, 254, 255, 256, 1023, 8192, 32768];
    const wasm = instantiate();
    for (const size of sizes) {
      let seed = size ^ 0x6ac14239;
      const indices = Uint8Array.from({ length: size }, () => {
        seed ^= seed << 13;
        seed ^= seed >>> 17;
        seed ^= seed << 5;
        return seed & 255;
      });
      expect(runLzw(indices, 8, wasm)).toEqual(referenceImageData(indices, 8));
    }
    for (const depth of [2, 3, 4, 6, 7]) {
      const indices = Uint8Array.from({ length: 1025 }, (_, index) => index & ((1 << depth) - 1));
      expect(runLzw(indices, depth, wasm)).toEqual(referenceImageData(indices, depth));
    }
  });

  it('writes a nine-bit end code after 127 distinct depth-7 indices', () => {
    const indices = Uint8Array.from({ length: 127 }, (_, index) => index);
    const imageData = runLzw(indices, 7);
    // Clear and 127 literals occupy 128 bytes. The end code needs nine more bits.
    expect(imageData).toEqual(Uint8Array.of(7, 130, 128, ...indices, 129, 0, 0));
    expect(imageData).toEqual(referenceImageData(indices, 7));

    const payload = imageData.subarray(2, -1);
    let bitOffset = 0;
    const readCode = (width: number) => {
      if (bitOffset + width > payload.byteLength * 8) throw new Error('Truncated GIF LZW code');
      let code = 0;
      for (let bit = 0; bit < width; bit++, bitOffset++) {
        code |= ((payload[bitOffset >> 3]! >> (bitOffset & 7)) & 1) << bit;
      }
      return code;
    };
    expect(readCode(8)).toBe(128);
    // This stream contains only literals, so decoding needs no dictionary lookups.
    const decoded = Uint8Array.from(indices, () => readCode(8));
    expect(decoded).toEqual(indices);
    expect(readCode(9)).toBe(129);
    expect(bitOffset).toBe(1033);
  });

  it('matches complete quantize/map/compress cycles for all presets and structured inputs', () => {
    const wasm = instantiate();
    for (const [width, height] of [
      [1, 1],
      [3, 5],
      [65, 33],
      [1920, 1080],
    ]) {
      for (const kind of width === 1920 ? ['flat'] : ['flat', 'text', 'gradient', 'noise']) {
        let seed = 0x12345678;
        const input = new Uint8Array(width! * height! * 4);
        for (let pixel = 0; pixel < input.length / 4; pixel++) {
          seed ^= seed << 13;
          seed ^= seed >>> 17;
          seed ^= seed << 5;
          const x = pixel % width!;
          const value =
            kind === 'flat'
              ? 79
              : kind === 'text'
                ? x % 5 < 2
                  ? 0
                  : 255
                : kind === 'gradient'
                  ? Math.floor((x * 255) / width!)
                  : seed & 255;
          input.set(
            [
              value,
              kind === 'noise' ? (seed >>> 8) & 255 : value,
              kind === 'noise' ? (seed >>> 16) & 255 : value,
              255,
            ],
            pixel * 4
          );
        }
        for (const colors of [64, 128, 256]) {
          const palette = runCompiled(input, colors, wasm);
          expect(palette.length).toBeLessThanOrEqual(colors);
          expect(wasm.map_palette(input.length, palette.length)).toBe(input.length / 4);
          const indices = new Uint8Array(
            wasm.memory.buffer,
            wasm.indices_ptr(),
            input.length / 4
          ).slice();
          expect(indices).toEqual(referenceApplyPalette(input, palette, 'rgb565'));
          expect(wasm.map_palette(input.length, palette.length)).toBe(-1);
          expect(wasm.quantize(input.length, colors)).toBe(-1);
          expect(runLzw(indices, 8, wasm)).toEqual(referenceImageData(indices, 8));
        }
      }
    }
  });

  it('rejects invalid indices and insufficient output without crossing the admitted extent', () => {
    const wasm = instantiate();
    expect(wasm.reserve_input(16)).toBe(0);
    const indices = new Uint8Array(wasm.memory.buffer, wasm.indices_ptr(), 4);
    indices.set([0, 1, 2, 4]);
    const pointer = wasm.lzw_output_ptr();
    const output = new Uint8Array(wasm.memory.buffer, pointer, 64);
    output.fill(0xa5);
    expect(wasm.lzw_encode(4, 2, 64)).toBe(-1);
    expect([...output]).toEqual(Array.from({ length: 64 }, () => 0xa5));
    indices[3] = 3;
    expect(wasm.lzw_encode(4, 2, 1)).toBe(-2);
    expect([...output.subarray(1)]).toEqual(Array.from({ length: 63 }, () => 0xa5));
    expect(wasm.lzw_encode(4, 2, wasm.memory.buffer.byteLength)).toBe(-2);
    expect(wasm.lzw_bound(0xffff_ffff)).toBe(0);
  });

  it('rejects malformed mapping and bounded LZW requests before writing output', () => {
    const wasm = instantiate();
    expect(wasm.map_palette(4, 1)).toBe(-1);
    expect(wasm.lzw_encode(1, 2, 64)).toBe(-1);
    expect(wasm.lzw_bound(0)).toBe(0);
    const input = rgba([[255, 0, 0, 255]]);
    expect(runMapped(input, [[255, 0, 0]], wasm)).toEqual(Uint8Array.of(0));
    expect(wasm.map_palette(input.length, 257)).toBe(-1);
    expect(wasm.lzw_encode(1, 1, 64)).toBe(-1);
    expect(wasm.lzw_encode(1, 2, 0)).toBe(-1);
  });
  it('rounds positive half ties as Math.round after both bin means and merges', () => {
    const withinBin = rgba([
      [4, 4, 4, 255],
      [5, 5, 5, 0],
    ]);
    expect(runCompiled(withinBin, 1)).toEqual([[5, 5, 5]]);

    const mergedBins = rgba([
      [127, 0, 0, 255],
      [128, 0, 0, 255],
    ]);
    expect(runCompiled(mergedBins, 1)).toEqual([[128, 0, 0]]);
  });

  it('splits on the largest population-weighted gain and averages occupied cells', () => {
    const input = rgba([
      [0, 0, 0, 0],
      [0, 4, 0, 255],
      [8, 0, 0, 0],
      [8, 4, 0, 255],
    ]);
    expect(runCompiled(input, 2)).toEqual([
      [0, 2, 0],
      [8, 2, 0],
    ]);
    expect(
      runCompiled(
        rgba([
          [4, 4, 4, 0],
          [7, 7, 7, 255],
        ]),
        256
      )
    ).toEqual([[6, 6, 6]]);
  });

  it('matches repeated-frame and supported larger-frame input without a 720px ceiling', () => {
    const wasm = instantiate();
    const input = new Uint8Array(1920 * 1080 * 4);
    for (let index = 0; index < input.length; index += 4) {
      input[index] = (index / 4) & 255;
      input[index + 1] = 79;
      input[index + 2] = 173;
      input[index + 3] = 255;
    }
    const palette = runCompiled(input, 64, wasm);
    expect(palette).toHaveLength(32);
    expect(runCompiled(input, 64, wasm)).toEqual(palette);
    const next = rgba([
      [0, 255, 0, 255],
      [255, 0, 255, 0],
      [0, 0, 0, 255],
    ]);
    expect(runCompiled(next, 2, wasm)).toEqual(runCompiled(next, 2));
  });

  it('rejects unreserved and malformed input with distinct ABI codes', () => {
    const wasm = instantiate();
    expect(wasm.reserve_input(0)).toBe(-1);
    expect(wasm.reserve_input(3)).toBe(-1);
    expect(wasm.quantize(4, 1)).toBe(-1);
    expect(wasm.quantize(4, 0)).toBe(-1);
  });
});

describe('conversion-owned WASM glue', () => {
  it('keeps a direct retained input exclusive until the asynchronous frame copy settles', async () => {
    vi.stubGlobal(
      'fetch',
      async () => new Response(wasmBytes, { headers: { 'content-type': 'application/wasm' } })
    );
    const reads = vi.fn();
    const q = await createGifScalarQuantizer(
      () => {},
      () => {},
      undefined,
      reads
    );
    expect(q.enableRetained(4)).toBe(true);
    const original = new Uint8Array([100, 20, 0, 1, 50, 60, 70, 2, 255, 128, 16, 3, 1, 2, 3, 4]);
    let complete!: () => void;
    const frame = {
      displayWidth: 2,
      displayHeight: 2,
      allocationSize: () => 16,
      copyTo(destination: AllowSharedBufferSource, opts?: VideoFrameCopyToOptions) {
        if (!(destination instanceof Uint8Array)) throw Error('Expected a byte view');
        return new Promise<PlaneLayout[]>((resolve) => {
          complete = () => {
            if (opts?.format === 'BGRA' || opts?.format === 'BGRX') {
              for (let i = 0; i < original.length; i += 4) {
                destination[i] = original[i + 2]!;
                destination[i + 1] = original[i + 1]!;
                destination[i + 2] = original[i]!;
                destination[i + 3] = original[i + 3]!;
              }
            } else {
              destination.set(original);
            }
            resolve([{ offset: 0, stride: 8 }]);
          };
        });
      },
    };
    const read = q.prepareNative!(frame, 2, 2, 0);
    expect(() => q.prepare(original, 2, 2, 0)).toThrow('readback is pending');
    expect(() => q.releaseRetained(1)).toThrow('readback is pending');
    complete();
    const prepared = await read;
    expect(reads).toHaveBeenCalledOnce();
    expect(reads.mock.calls[0]![0]).toBeGreaterThanOrEqual(0);
    expect(prepared).not.toBeNull();
    expect([...prepared!]).toEqual([...original]);
    const colors = q.quantizePreparedRetained(8);
    const handle = q.mapRetained(prepared!, colors);
    q.releaseRetained(handle);
    const transient = {
      ...frame,
      copyTo: vi.fn(async () => {
        throw new DOMException('Frame unavailable', 'InvalidStateError');
      }),
    };
    expect(await q.prepareNative!(transient, 2, 2, 0)).toBeNull();
    expect(await q.prepareNative!(transient, 2, 2, 0)).toBeNull();
    expect(transient.copyTo).toHaveBeenCalledTimes(2);
    const failed = {
      ...frame,
      copyTo: vi.fn(async () => {
        throw new DOMException('Format unavailable', 'NotSupportedError');
      }),
    };
    expect(await q.prepareNative!(failed, 2, 2, 0)).toBeNull();
    expect(await q.prepareNative!(failed, 2, 2, 0)).toBeNull();
    expect(failed.copyTo).toHaveBeenCalledOnce();
    expect(reads).toHaveBeenCalledOnce();
    expect(() => q.prepare(original, 2, 2, 0)).not.toThrow();
  });

  it.each(['resolve', 'reject'])(
    'keeps the input reserved until cancelled copyTo settles (%s)',
    async (outcome) => {
      vi.stubGlobal(
        'fetch',
        async () => new Response(wasmBytes, { headers: { 'content-type': 'application/wasm' } })
      );
      const controller = new AbortController();
      const encoder = await createGifScalarQuantizer(
        () => {},
        () => {},
        controller.signal
      );
      expect(encoder.enableRetained(4)).toBe(true);
      const pixels = new Uint8Array(16);
      const gate = Promise.withResolvers<PlaneLayout[]>();
      let destination: Uint8Array | undefined;
      const read = encoder.prepareNative!(
        {
          displayWidth: 2,
          displayHeight: 2,
          allocationSize: () => 16,
          copyTo(view: AllowSharedBufferSource) {
            if (!(view instanceof Uint8Array)) throw Error('Missing byte destination');
            destination = view;
            return gate.promise;
          },
        },
        2,
        2,
        0
      );
      controller.abort();
      expect(() => encoder.prepare(pixels, 2, 2, 0)).toThrow('readback is pending');
      expect(() => encoder.releaseRetained(1)).toThrow('readback is pending');
      destination!.fill(17);
      if (outcome === 'resolve') gate.resolve([{ offset: 0, stride: 8 }]);
      else gate.reject(new DOMException('Late read failure', 'InvalidStateError'));
      await expect(read).rejects.toMatchObject({ name: 'AbortError' });
      expect(() => encoder.quantizePreparedRetained(8)).toThrow('Conversion cancelled');
      const next = await createGifScalarQuantizer(
        () => {},
        () => {}
      );
      expect(next.enableRetained(4)).toBe(true);
      next.prepare(pixels, 2, 2, 0);
      expect(next.quantizePreparedRetained(8)).toBeGreaterThan(0);
    }
  );

  it('emits the same complete GIF bytes as the JS-index path with deferred compression', async () => {
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(wasmBytes, {
          status: 200,
          headers: { 'content-type': 'application/wasm' },
        })
    );
    const legacy = await createGifScalarQuantizer(
      () => {},
      () => {}
    );
    const retained = await createGifScalarQuantizer(
      () => {},
      () => {}
    );
    const width = 17;
    const height = 13;
    const pixels = width * height;
    expect(retained.enableRetained(pixels)).toBe(true);
    const legacyWriter = new OwnedGifWriter(4096, 1 << 20, () => {}, legacy.compress);
    const retainedWriter = new OwnedGifWriter(
      4096,
      1 << 20,
      () => {},
      () => {
        throw new Error('Retained writer must consume precompressed data');
      }
    );
    const inputs = [1, 9].map((seed) => {
      const input = new Uint8Array(pixels * 4);
      for (let pixel = 0; pixel < pixels; pixel++) {
        input.set(
          [
            (pixel * 17 + seed) & 255,
            (pixel * 31 + seed * 3) & 255,
            (pixel * 7 + seed * 5) & 255,
            255,
          ],
          pixel * 4
        );
      }
      return input;
    });
    const legacyFrames = inputs.map((input) => {
      legacy.prepare(input, width, height, 8);
      const palette = legacy.quantizePrepared(128);
      const index = legacy.mapPalette(input, palette);
      const compact: number[][] = [];
      const byColor = new Map<string, number>();
      for (let pixel = 0; pixel < index.length; pixel++) {
        const color = palette[index[pixel]!]!;
        const key = color.join(',');
        let mapped = byColor.get(key);
        if (mapped === undefined) {
          mapped = compact.length;
          compact.push(color);
          byColor.set(key, mapped);
        }
        index[pixel] = mapped;
      }
      return { index, palette: compact };
    });
    const encode = (frame: number, handle: number) => {
      const legacyFrame = legacyFrames[frame]!;
      const local = retained.retainedPalette(handle);
      expect(local).toEqual(Uint8Array.from(legacyFrame.palette.flat()));
      const depth = Math.max(2, Math.ceil(Math.log2(local.length / 3)));
      const options = { palette: legacyFrame.palette, colorDepth: depth, delay: 20 };
      legacyWriter.writeFrame(legacyFrame.index, width, height, options);
      const compressed = retained.compressRetained(handle, depth);
      retainedWriter.writeCompressedFrame(compressed, pixels, width, height, {
        palette: local,
        colorDepth: depth,
        delay: 20,
      });
      if (frame === 0) retained.captureGlobalPalette(handle);
    };
    retained.prepare(inputs[0]!, width, height, 8);
    const firstCount = retained.quantizePreparedRetained(128);
    const first = retained.promoteRetained(retained.mapRetained(inputs[0]!, firstCount));
    retained.prepare(inputs[1]!, width, height, 8);
    const nextCount = retained.quantizePreparedRetained(128);
    const transientNext = retained.mapRetained(inputs[1]!, nextCount);
    encode(0, first);
    retained.releaseRetained(first);
    const second = retained.promoteRetained(transientNext);
    encode(1, second);
    retained.releaseRetained(second);
    legacyWriter.finish();
    retainedWriter.finish();
    expect(retainedWriter.bytes()).toEqual(legacyWriter.bytes());
  });

  it('preserves ABI 3 retained admission on both sides of a linear memory page', async () => {
    vi.stubGlobal(
      'fetch',
      async () => new Response(wasmBytes, { headers: { 'content-type': 'application/wasm' } })
    );
    const setCapacity = vi.fn();
    const quantize = await createGifScalarQuantizer(() => {}, setCapacity);
    // Two more pixels cross the 386-page limit. Retaining these indexes can
    // exhaust the main-thread budget when the writer copies the final GIF.
    expect(quantize.enableRetained(1422 * 2598)).toBe(false);
    expect(setCapacity).toHaveBeenCalledTimes(1);
    expect(quantize.enableRetained(1318 * 2803)).toBe(true);
    expect(setCapacity).toHaveBeenLastCalledWith(386 * 65_536);
  });

  it('chooses whole-conversion fallback only for prospective retained capacity refusal', async () => {
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(wasmBytes, {
          status: 200,
          headers: { 'content-type': 'application/wasm' },
        })
    );
    const quantize = await createGifScalarQuantizer(
      (oldBytes) => {
        if (oldBytes > 0) throw new ConversionMemoryLimitError('aggregate guard refused');
      },
      () => {}
    );
    expect(quantize.enableRetained(1920 * 1080)).toBe(false);
    expect(quantize.enableRetained(3840 * 2160)).toBe(false);
    const input = rgba([[10, 20, 30, 255]]);
    expect(quantize(input, 2)).toEqual([[10, 20, 30]]);

    const terminal = await createGifScalarQuantizer(
      (oldBytes) => {
        if (oldBytes > 0) throw new GifScalarMemoryError('actual growth failed');
      },
      () => {}
    );
    expect(() => terminal.enableRetained(1920 * 1080)).toThrow(GifScalarMemoryError);
  });

  it('retains two protected indexes while compressing a predecessor after mapping a successor', async () => {
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(wasmBytes, {
          status: 200,
          headers: { 'content-type': 'application/wasm' },
        })
    );
    const quantize = await createGifScalarQuantizer(
      () => {},
      () => {}
    );
    const width = 17;
    const height = 13;
    const pixels = width * height;
    expect(quantize.enableRetained(pixels)).toBe(true);
    const makeFrame = (seed: number) => {
      const input = new Uint8Array(pixels * 4);
      for (let pixel = 0; pixel < pixels; pixel++) {
        input.set(
          [
            (pixel * 17 + seed) & 255,
            (pixel * 31 + seed * 3) & 255,
            (pixel * 7 + seed * 5) & 255,
            255,
          ],
          pixel * 4
        );
      }
      return input;
    };
    const map = (input: Uint8Array) => {
      quantize.prepare(input, width, height, 8);
      const count = quantize.quantizePreparedRetained(128);
      return quantize.mapRetained(input, count);
    };
    const first = map(makeFrame(1));
    const firstPalette = quantize.retainedPalette(first);
    expect(firstPalette.length).toBeGreaterThan(0);
    const pending = quantize.promoteRetained(first);
    expect(() => quantize.retainedPaletteLength(first)).toThrow(GifScalarAbiError);
    const second = map(makeFrame(9));
    expect(quantize.sameRetainedPixels(pending, second)).toBe(false);
    const depth = Math.max(2, Math.ceil(Math.log2(firstPalette.length / 3)));
    const predecessorData = quantize.compressRetained(pending, depth).slice();
    expect(predecessorData.length).toBeGreaterThan(2);
    const successor = quantize.promoteRetained(second);
    expect(quantize.retainedPalette(successor).length).toBeGreaterThan(0);
    quantize.captureGlobalPalette(pending);
    quantize.remapRetainedGlobal(successor);
    quantize.releaseRetained(pending);
    expect(() => quantize.compressRetained(pending, depth)).toThrow(GifScalarAbiError);
    const repeated = map(makeFrame(9));
    expect(quantize.sameRetainedPixels(successor, repeated)).toBe(true);
    quantize.releaseRetained(repeated);
    quantize.releaseRetained(successor);
  });

  it('matches complete gifenc bytes after native Bayer preparation from oversized pooled RGBA', async () => {
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(wasmBytes, {
          status: 200,
          headers: { 'content-type': 'application/wasm' },
        })
    );
    const quantize = await createGifScalarQuantizer(
      () => {},
      () => {}
    );
    const owned = new OwnedGifWriter(
      4096,
      1 << 20,
      () => {},
      (indices, depth) => quantize.compress(indices, depth)
    );
    const oracle = referenceGifEncoder({ auto: true });
    const width = 17;
    const height = 13;
    const bayer = [
      0, 32, 8, 40, 2, 34, 10, 42, 48, 16, 56, 24, 50, 18, 58, 26, 12, 44, 4, 36, 14, 46, 6, 38, 60,
      28, 52, 20, 62, 30, 54, 22, 3, 35, 11, 43, 1, 33, 9, 41, 51, 19, 59, 27, 49, 17, 57, 25, 15,
      47, 7, 39, 13, 45, 5, 37, 63, 31, 55, 23, 61, 29, 53, 21,
    ];
    for (const [frame, [colors, strength]] of [
      [64, 0],
      [128, 8],
      [256, 12],
    ].entries()) {
      const backing = new Uint8Array(width * height * 4 + 32);
      for (let pixel = 0; pixel < width * height; pixel++) {
        const offset = pixel * 4;
        backing.set(
          [
            (pixel * 17 + frame * 13) & 255,
            (pixel * 3 + frame * 29) & 255,
            (pixel * 31 + frame * 7) & 255,
            pixel & 1,
          ],
          offset
        );
      }
      backing.fill(0xa5, width * height * 4);
      const source = backing.subarray(0, width * height * 4);
      const expected = source.slice();
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const threshold = (((bayer[(y & 7) * 8 + (x & 7)]! - 32) * strength!) / 64) | 0;
          const offset = (y * width + x) * 4;
          for (let channel = 0; channel < 3; channel++) {
            expected[offset + channel] = Math.max(
              0,
              Math.min(255, expected[offset + channel]! + threshold)
            );
          }
        }
      }
      quantize.prepare(source, width, height, strength!);
      const palette = quantize.quantizePrepared(colors!);
      expect(palette).toEqual(runCompiled(expected, colors!));
      const indices = quantize.mapPalette(source, palette);
      const oracleIndices = referenceApplyPalette(expected, palette, 'rgb565');
      expect(indices).toEqual(oracleIndices);
      const depth = Math.max(2, Math.ceil(Math.log2(palette.length)));
      const options = { palette, colorDepth: depth, delay: 20 };
      owned.writeFrame(indices, width, height, options);
      oracle.writeFrame(oracleIndices, width, height, { ...options, repeat: 0 });
      expect(backing.subarray(width * height * 4)).toEqual(new Uint8Array(32).fill(0xa5));
    }
    owned.finish();
    oracle.finish();
    expect(owned.bytes()).toEqual(oracle.bytes());
  });

  it('precharges initial memory and growth, then matches the ordered palette', async () => {
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(wasmBytes, {
          status: 200,
          headers: { 'content-type': 'application/wasm' },
        })
    );
    const admissions: Array<[number, number]> = [];
    const capacities: number[] = [];
    const quantize = await createGifScalarQuantizer(
      (oldBytes, newBytes) => admissions.push([oldBytes, newBytes]),
      (bytes) => capacities.push(bytes)
    );
    const input = rgba([
      [1, 2, 3, 255],
      [250, 240, 230, 255],
    ]);
    expect(quantize(input, 2)).toEqual([
      [1, 2, 3],
      [250, 240, 230],
    ]);
    expect(() => quantize(null as never, 2)).toThrow(GifScalarAbiError);
    expect(() => quantize.quantizePrepared(2)).toThrow(GifScalarAbiError);
    expect(admissions[0]).toEqual([0, 8 * 1024 * 1024]);
    expect(capacities[0]).toBeLessThanOrEqual(8 * 1024 * 1024);
    expect(capacities.at(-1)).toBeLessThanOrEqual(12 * 1024 * 1024);
  });

  it('fails closed on bad MIME and denied growth', async () => {
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(wasmBytes, {
          status: 200,
          headers: { 'content-type': 'text/html' },
        })
    );
    await expect(
      createGifScalarQuantizer(
        () => {},
        () => {}
      )
    ).rejects.toBeInstanceOf(GifScalarLoadError);
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(wasmBytes, {
          status: 200,
          headers: { 'content-type': 'application/wasm' },
        })
    );
    const quantize = await createGifScalarQuantizer(
      (oldBytes) => {
        if (oldBytes > 0) throw new GifScalarMemoryError('denied');
      },
      () => {}
    );
    const input = new Uint8Array(1920 * 1080 * 4);
    expect(() => quantize(input, 64)).toThrow(GifScalarMemoryError);
  });

  it('precompiles without allocating memory and enforces admission before instantiation', async () => {
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(wasmBytes, {
          status: 200,
          headers: { 'content-type': 'application/wasm' },
        })
    );
    const compiled = compileGifScalarModule();
    const order: string[] = [];
    const quantize = await createGifScalarQuantizer(
      (oldBytes, newBytes) => {
        order.push(`admit:${oldBytes}:${newBytes}`);
      },
      (bytes) => {
        order.push(`cap:${bytes}`);
      },
      undefined,
      undefined,
      compiled
    );
    expect(order[0]).toBe(`admit:0:${8 * 1024 * 1024}`);
    expect(order[1]).toMatch(/^cap:\d+$/);
    expect(
      quantize(
        rgba([
          [10, 20, 30, 255],
          [200, 210, 220, 255],
        ]),
        2
      )
    ).toEqual([
      [10, 20, 30],
      [200, 210, 220],
    ]);

    // Precompiled path rejects before awaiting/instantiating when memory admission fails.
    await expect(
      createGifScalarQuantizer(
        () => {
          throw new GifScalarMemoryError('budget exceeded');
        },
        () => {},
        undefined,
        undefined,
        Promise.resolve(new WebAssembly.Module(wasmBytes))
      )
    ).rejects.toBeInstanceOf(GifScalarMemoryError);

    // Precompiled path propagates abort and bad MIME failures cleanly.
    const controller = new AbortController();
    controller.abort();
    await expect(compileGifScalarModule(controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(wasmBytes, {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        })
    );
    await expect(compileGifScalarModule()).rejects.toBeInstanceOf(GifScalarLoadError);
    await expect(
      createGifScalarQuantizer(
        () => {},
        () => {},
        undefined,
        undefined,
        Promise.reject(new GifScalarLoadError('boom'))
      )
    ).rejects.toBeInstanceOf(GifScalarLoadError);
  });

  it('prepare_bgrx matches prepare_rgba bit-for-bit across strengths and locks BGRX native fallback', async () => {
    const freshWasmBytes = readFileSync(
      new URL('../../../src/services/gif-scalar-quantizer.wasm', import.meta.url)
    );
    const width = 13;
    const height = 9;
    const len = width * height * 4;
    const bgrx = new Uint8Array(len);
    for (let i = 0; i < width * height; i++) {
      const r = (i * 37 + 13) & 255;
      const g = (i * 73 + 41) & 255;
      const b = (i * 19 + 199) & 255;
      const x = (i * 11 + 7) & 255;
      bgrx.set([b, g, r, x], i * 4);
    }

    for (const strength of [0, 8, 12, 255]) {
      for (const testWidth of [1, 3, 4, 5, 7, 8, 9, 13, 16, 17]) {
        const testLen = testWidth * height * 4;
        const rIn = new Uint8Array(testLen);
        const bIn = new Uint8Array(testLen);
        for (let i = 0; i < testWidth * height; i++) {
          const r = (i * 37 + 13) & 255;
          const g = (i * 73 + 41) & 255;
          const b = (i * 19 + 199) & 255;
          const x = (i * 11 + 7) & 255;
          rIn.set([r, g, b, x], i * 4);
          bIn.set([b, g, r, x], i * 4);
        }
        const a = new WebAssembly.Instance(new WebAssembly.Module(freshWasmBytes), {}).exports as {
          memory: WebAssembly.Memory;
          input_ptr(): number;
          reserve_input(l: number): number;
          prepare_rgba(l: number, w: number, h: number, s: number): number;
          prepare_bgrx(l: number, w: number, h: number, s: number): number;
        };
        const b = new WebAssembly.Instance(new WebAssembly.Module(freshWasmBytes), {})
          .exports as typeof a;
        expect(a.reserve_input(testLen)).toBe(0);
        expect(b.reserve_input(testLen)).toBe(0);
        new Uint8Array(a.memory.buffer, a.input_ptr(), testLen).set(rIn);
        new Uint8Array(b.memory.buffer, b.input_ptr(), testLen).set(bIn);
        expect(a.prepare_rgba(testLen, testWidth, height, strength)).toBe(0);
        expect(b.prepare_bgrx(testLen, testWidth, height, strength)).toBe(0);
        expect(new Uint8Array(b.memory.buffer, b.input_ptr(), testLen)).toEqual(
          new Uint8Array(a.memory.buffer, a.input_ptr(), testLen)
        );
      }
    }

    // Native readback prefers BGRA, falls back BGRA -> BGRX -> RGBX, and locks the winning format.
    vi.stubGlobal(
      'fetch',
      async () => new Response(freshWasmBytes, { headers: { 'content-type': 'application/wasm' } })
    );
    const recorded: Array<{ ms: number; format: string }> = [];
    const q = await createGifScalarQuantizer(
      () => {},
      () => {},
      undefined,
      (ms, format) => {
        recorded.push({ ms, format });
      }
    );
    expect(q.enableRetained(width * height)).toBe(true);
    const attemptedFormats: string[] = [];
    const frame = {
      displayWidth: width,
      displayHeight: height,
      allocationSize: () => len,
      copyTo: vi.fn(async (dest: AllowSharedBufferSource, opts?: VideoFrameCopyToOptions) => {
        const format = String(opts?.format);
        attemptedFormats.push(format);
        if (format === 'BGRA') throw new DOMException('no BGRA', 'NotSupportedError');
        (dest as Uint8Array).set(bgrx);
        return [{ offset: 0, stride: width * 4 }];
      }),
    };
    const first = await q.prepareNative!(frame, width, height, 8);
    expect(first).not.toBeNull();
    expect(attemptedFormats).toEqual(['BGRA', 'BGRX']);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.format).toBe('BGRX');
    const c1 = q.quantizePreparedRetained(32);
    const h1 = q.mapRetained(first!, c1);
    q.releaseRetained(h1);

    attemptedFormats.length = 0;
    const second = await q.prepareNative!(frame, width, height, 8);
    expect(second).not.toBeNull();
    expect(attemptedFormats).toEqual(['BGRX']);
    expect(recorded).toHaveLength(2);
    expect(recorded[1]!.format).toBe('BGRX');
  });

  it('prepare_scaled_rotated matches reference box2x, bilinear, and 90/180/270 rotations and works via prepareNativeTransform', async () => {
    const freshWasmBytes = readFileSync(
      new URL('../../../src/services/gif-scalar-quantizer.wasm', import.meta.url)
    );
    const makeExports = () => {
      const exports = new WebAssembly.Instance(new WebAssembly.Module(freshWasmBytes), {})
        .exports as {
        memory: WebAssembly.Memory;
        input_ptr(): number;
        reserve_input(l: number): number;
        prepare_scaled_rotated(
          srcOffset: number,
          srcW: number,
          srcH: number,
          dstW: number,
          dstH: number,
          rotation: number,
          swapRb: number,
          strength: number
        ): number;
      };
      return exports;
    };
    const ensureMem = (ex: ReturnType<typeof makeExports>, end: number) => {
      if (end > ex.memory.buffer.byteLength) {
        ex.memory.grow(Math.ceil((end - ex.memory.buffer.byteLength) / 65536));
      }
    };
    const makeBgrx = (w: number, h: number) => {
      const buf = new Uint8Array(w * h * 4);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 4;
          const r = (x * 19 + y * 37 + 5) & 255;
          const g = (x * 11 + y * 53 + 17) & 255;
          const b = (x * 29 + y * 13 + 91) & 255;
          buf[i] = b;
          buf[i + 1] = g;
          buf[i + 2] = r;
          buf[i + 3] = 200;
        }
      }
      return buf;
    };

    // 1. Exact 2x2 box downscale in-place (18x12 -> 9x6, exercises both SIMD and scalar tail).
    {
      const srcW = 18;
      const srcH = 12;
      const dstW = 9;
      const dstH = 6;
      const src = makeBgrx(srcW, srcH);
      const ex = makeExports();
      const inputPtr = ex.input_ptr();
      ensureMem(ex, inputPtr + src.byteLength);
      expect(ex.reserve_input(dstW * dstH * 4)).toBe(0);
      new Uint8Array(ex.memory.buffer, inputPtr, src.byteLength).set(src);
      expect(ex.prepare_scaled_rotated(inputPtr, srcW, srcH, dstW, dstH, 0, 1, 0)).toBe(0);
      const out = new Uint8Array(ex.memory.buffer, inputPtr, dstW * dstH * 4);
      for (let dy = 0; dy < dstH; dy++) {
        for (let dx = 0; dx < dstW; dx++) {
          const avg = (ch: number) => {
            const p00 = src[(dy * 2 * srcW + dx * 2) * 4 + ch]!;
            const p01 = src[(dy * 2 * srcW + dx * 2 + 1) * 4 + ch]!;
            const p10 = src[((dy * 2 + 1) * srcW + dx * 2) * 4 + ch]!;
            const p11 = src[((dy * 2 + 1) * srcW + dx * 2 + 1) * 4 + ch]!;
            return (p00 + p01 + p10 + p11 + 2) >> 2;
          };
          const oi = (dy * dstW + dx) * 4;
          expect([out[oi], out[oi + 1], out[oi + 2], out[oi + 3]]).toEqual([
            avg(2),
            avg(1),
            avg(0),
            255,
          ]);
        }
      }
    }

    // 2. General bilinear downscale in-place (15x9 -> 10x6).
    {
      const srcW = 15;
      const srcH = 9;
      const dstW = 10;
      const dstH = 6;
      const src = makeBgrx(srcW, srcH);
      const ex = makeExports();
      const inputPtr = ex.input_ptr();
      ensureMem(ex, inputPtr + src.byteLength);
      expect(ex.reserve_input(dstW * dstH * 4)).toBe(0);
      new Uint8Array(ex.memory.buffer, inputPtr, src.byteLength).set(src);
      expect(ex.prepare_scaled_rotated(inputPtr, srcW, srcH, dstW, dstH, 0, 1, 0)).toBe(0);
      const out = new Uint8Array(ex.memory.buffer, inputPtr, dstW * dstH * 4);
      for (let dy = 0; dy < dstH; dy++) {
        const yQ8 = Math.max(
          0,
          Math.min((srcH - 1) * 256, Math.floor(((2 * dy + 1) * srcH * 256) / (2 * dstH)) - 128)
        );
        const sy0 = yQ8 >> 8;
        const sy1 = Math.min(srcH - 1, sy0 + 1);
        const wy = yQ8 & 255;
        for (let dx = 0; dx < dstW; dx++) {
          const xQ8 = Math.max(
            0,
            Math.min((srcW - 1) * 256, Math.floor(((2 * dx + 1) * srcW * 256) / (2 * dstW)) - 128)
          );
          const sx0 = xQ8 >> 8;
          const sx1 = Math.min(srcW - 1, sx0 + 1);
          const wx = xQ8 & 255;
          const interp = (ch: number) => {
            const w00 = (256 - wx) * (256 - wy);
            const w01 = wx * (256 - wy);
            const w10 = (256 - wx) * wy;
            const w11 = wx * wy;
            const c00 = src[(sy0 * srcW + sx0) * 4 + ch]!;
            const c01 = src[(sy0 * srcW + sx1) * 4 + ch]!;
            const c10 = src[(sy1 * srcW + sx0) * 4 + ch]!;
            const c11 = src[(sy1 * srcW + sx1) * 4 + ch]!;
            return (w00 * c00 + w01 * c01 + w10 * c10 + w11 * c11 + 32768) >> 16;
          };
          const oi = (dy * dstW + dx) * 4;
          expect([out[oi], out[oi + 1], out[oi + 2], out[oi + 3]]).toEqual([
            interp(2),
            interp(1),
            interp(0),
            255,
          ]);
        }
      }
    }

    // 3. Exact 90/180/270 rotations (12x8) matching Canvas coordinate transforms.
    for (const rot of [90, 180, 270] as const) {
      const srcW = 12;
      const srcH = 8;
      const dstW = rot === 180 ? srcW : srcH;
      const dstH = rot === 180 ? srcH : srcW;
      const src = makeBgrx(srcW, srcH);
      const ex = makeExports();
      const inputPtr = ex.input_ptr();
      const dstLen = dstW * dstH * 4;
      const srcOffset = (inputPtr + dstLen + 15) & ~15;
      ensureMem(ex, srcOffset + src.byteLength);
      expect(ex.reserve_input(dstLen)).toBe(0);
      new Uint8Array(ex.memory.buffer, srcOffset, src.byteLength).set(src);
      expect(ex.prepare_scaled_rotated(srcOffset, srcW, srcH, dstW, dstH, rot, 1, 0)).toBe(0);
      const out = new Uint8Array(ex.memory.buffer, inputPtr, dstLen);
      for (let sy = 0; sy < srcH; sy++) {
        for (let sx = 0; sx < srcW; sx++) {
          const dx = rot === 90 ? srcH - 1 - sy : rot === 180 ? srcW - 1 - sx : sy;
          const dy = rot === 90 ? sx : rot === 180 ? srcH - 1 - sy : srcW - 1 - sx;
          const si = (sy * srcW + sx) * 4;
          const di = (dy * dstW + dx) * 4;
          expect([out[di], out[di + 1], out[di + 2], out[di + 3]]).toEqual([
            src[si + 2],
            src[si + 1],
            src[si],
            255,
          ]);
        }
      }
    }

    // 4. Reject upscale, overlap, and invalid rotation.
    {
      const ex = makeExports();
      const inputPtr = ex.input_ptr();
      expect(ex.reserve_input(8 * 8 * 4)).toBe(0);
      expect(ex.prepare_scaled_rotated(inputPtr, 4, 4, 8, 8, 0, 0, 0)).toBe(-1);
      expect(ex.prepare_scaled_rotated(inputPtr, 8, 8, 8, 8, 90, 0, 0)).toBe(-1);
      expect(ex.prepare_scaled_rotated(inputPtr, 8, 8, 8, 8, 45, 0, 0)).toBe(-1);
    }

    // 5. prepareNativeTransform end-to-end with stubbed VideoFrame (BGRA -> 90deg + 0.5x).
    {
      vi.stubGlobal(
        'fetch',
        async () =>
          new Response(freshWasmBytes, { headers: { 'content-type': 'application/wasm' } })
      );
      const q = await createGifScalarQuantizer(
        () => {},
        () => {}
      );
      const srcW = 16;
      const srcH = 12;
      const src = makeBgrx(srcW, srcH);
      const dstW = 6;
      const dstH = 8;
      const frame = {
        displayWidth: srcW,
        displayHeight: srcH,
        allocationSize: () => src.byteLength,
        copyTo: vi.fn(async (dest: AllowSharedBufferSource) => {
          (dest as Uint8Array).set(src);
          return [{ offset: 0, stride: srcW * 4 }];
        }),
      };
      const out = await q.prepareNativeTransform!(frame, dstW, dstH, 90, 8, true);
      expect(out).not.toBeNull();
      expect(out!.byteLength).toBe(dstW * dstH * 4);
      const encoded = q.encodeWorkerPrepared!(32, 0);
      expect(encoded).not.toBeNull();
      expect(encoded!.indexed.byteLength).toBe(dstW * dstH);
    }
  });
});
