// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

import { compileVp8, Vp8TestJob } from '../../scripts/test/owned-vp8-v2-abi.ts';
import { digest, type Engine } from './browser.ts';

const width = 384,
  height = 216,
  pixels = width * height;
const frameBytes = pixels * 4;
export function decode(path: string) {
  const rgba = execFileSync(
    'ffmpeg',
    [
      '-nostdin',
      '-v',
      'error',
      '-threads',
      '1',
      '-i',
      path,
      '-pix_fmt',
      'rgba',
      '-f',
      'rawvideo',
      '-',
    ],
    { maxBuffer: 16 * frameBytes }
  );
  assert.equal(rgba.length, 15 * frameBytes);
  return Array.from({ length: 15 }, (_, i) => rgba.subarray(i * frameBytes, (i + 1) * frameBytes));
}

type Gif = {
  memory: WebAssembly.Memory;
  abi_version(): number;
  retained_layout_end(n: number): number;
  enable_retained(n: number): number;
  reserve_input(n: number): number;
  input_ptr(): number;
  prepare_rgba(n: number, w: number, h: number, strength: number): number;
  quantize(n: number, colors: number): number;
  map_retained(n: number, colors: number): number;
  retained_result_ptr(): number;
  promote_retained(handle: number): number;
  retained_palette_len(handle: number): number;
  retained_palette_ptr(handle: number): number;
  lzw_bound(n: number): number;
  lzw_encode_retained(handle: number, depth: number, bound: number): number;
  lzw_output_ptr(): number;
  release_retained(handle: number): number;
};

function gifJob(module: WebAssembly.Module) {
  const gif = new WebAssembly.Instance(module).exports as unknown as Gif;
  assert.equal(gif.abi_version(), 3);
  const end = gif.retained_layout_end(frameBytes);
  assert(end > 0 && end <= 16 * 1024 * 1024);
  gif.memory.grow(Math.ceil(Math.max(0, end - gif.memory.buffer.byteLength) / 65536));
  assert.equal(gif.enable_retained(frameBytes), 0);
  const data = new Uint8Array(gif.memory.buffer);
  const handle = () => new DataView(data.buffer, gif.retained_result_ptr(), 8).getUint32(4, true);
  return {
    encode(frame: Uint8Array) {
      assert.equal(gif.reserve_input(frameBytes), 0);
      data.set(frame, gif.input_ptr());
      assert.equal(gif.prepare_rgba(frameBytes, width, height, 8), 0);
      const colors = gif.quantize(frameBytes, 128);
      assert(colors > 0 && colors <= 128);
      assert.equal(gif.map_retained(frameBytes, colors), 0);
      assert.equal(gif.promote_retained(handle()), 0);
      const slot = handle();
      const count = gif.retained_palette_len(slot);
      assert(count > 0 && count <= colors);
      const size = gif.lzw_encode_retained(
        slot,
        Math.max(2, Math.ceil(Math.log2(count))),
        gif.lzw_bound(pixels)
      );
      assert(size > 0);
      const palette = new Uint8Array(
        data.buffer,
        gif.retained_palette_ptr(slot),
        count * 3
      ).slice();
      const payload = new Uint8Array(data.buffer, gif.lzw_output_ptr(), size).slice();
      assert.equal(gif.release_retained(slot), 0);
      return [palette, payload];
    },
    capacity: data.length,
  };
}

// Compile once per arm. Each observation owns one new instance for the entire clip.
export function encoder(engine: Engine, binary: Buffer, frames: Uint8Array[]) {
  const bytes = Uint8Array.from(binary);
  const module = engine === 'gif' ? new WebAssembly.Module(bytes) : compileVp8(bytes);
  return async (delay: number) => {
    const output: Uint8Array[] = [];
    let capacity = 0,
      delayMs = 0;
    const start = performance.now();
    if (module instanceof WebAssembly.Module) {
      const job = gifJob(module);
      for (const frame of frames) output.push(...job.encode(frame));
      capacity = job.capacity;
    } else {
      const job = new Vp8TestJob(module);
      try {
        for (const frame of frames) {
          const result = await job.encode(frame, {
            width,
            height,
            stride: width * 4,
            layout: 0,
            quality: 60,
          });
          output.push(result.bytes);
          capacity = Math.max(capacity, result.capacity);
        }
      } finally {
        job.retire();
      }
    }
    if (delay) {
      const begin = performance.now();
      await sleep(delay);
      delayMs = performance.now() - begin;
    }
    const ms = performance.now() - start;
    // Include boundaries so different frame splits cannot compare equal.
    return {
      ms,
      delayMs,
      capacity,
      frames: frames.length,
      bytes: output.reduce((n, p) => n + p.length, 0),
      sha256: digest(Buffer.from(output.map(digest).join(''))),
    };
  };
}
