// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { readFileSync } from 'node:fs';

import { globalBufferPool } from '@services/buffer-pool';
import { OwnedGifWriter } from '@services/gif-owned-writer';
import {
  compactIndexedPalette,
  gifColorDepth,
  remapToGifGlobalPalette,
  sameExpandedGifPixels,
} from '@services/gif-palette-utils';
import { createGifScalarQuantizer } from '@services/gif-scalar-wasm';
import { GifWorkerPool, type GifEncodedWorkerResult } from '@services/gif-worker-pool';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

const gifWasmBytes = readFileSync(
  new URL('../../../src/services/gif-scalar-quantizer.wasm', import.meta.url)
);

function makeFrame(width: number, height: number, seed: number): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = (i * 3 + seed * 40) & 255;
    rgba[i + 1] = (i * 7 + seed * 15) & 255;
    rgba[i + 2] = (seed * 70) & 255;
    rgba[i + 3] = 255;
  }
  return rgba;
}

afterEach(() => {
  vi.restoreAllMocks();
  globalBufferPool.clear();
});

describe('GifWorkerPool', () => {
  it('reorders out-of-order frames, broadcasts global palette, and matches serial output', async () => {
    const module = new WebAssembly.Module(gifWasmBytes);
    const width = 12;
    const height = 10;
    const frames = [
      makeFrame(width, height, 1),
      makeFrame(width, height, 1), // exact duplicate of frame 0
      makeFrame(width, height, 2),
      makeFrame(width, height, 3),
    ];

    // Serial encoding
    const serialQuant = await createGifScalarQuantizer(
      () => undefined,
      () => undefined,
      undefined,
      undefined,
      Promise.resolve(module)
    );
    const serialWriter = new OwnedGifWriter(
      4096,
      1024 * 1024,
      () => undefined,
      (indices, depth) => serialQuant.compress(indices, depth)
    );
    let serialGlobal: number[][] | null = null;
    for (let i = 0; i < frames.length; i++) {
      serialQuant.prepare(frames[i]!, width, height, 8);
      const rawPalette = serialQuant.quantizePrepared(64);
      const indexed = serialQuant.mapPalette(frames[i]!, rawPalette);
      const compact = compactIndexedPalette(indexed, rawPalette);
      const useGlobal =
        serialGlobal !== null && remapToGifGlobalPalette(indexed, compact.palette, serialGlobal);
      if (!serialGlobal) serialGlobal = compact.palette;
      serialWriter.writeFrame(indexed, width, height, {
        ...(useGlobal ? {} : { palette: compact.palette }),
        colorDepth: gifColorDepth((useGlobal ? serialGlobal : compact.palette).length),
        delay: 50,
      });
    }
    serialWriter.finish();
    const serialBytes = serialWriter.bytes();

    // Parallel pool encoding with forced out-of-order responses
    const received: GifEncodedWorkerResult[] = [];
    let workerSeq = 0;
    const pool = await GifWorkerPool.create({
      width,
      height,
      estimatedFrames: frames.length,
      assertMemory: () => undefined,
      precompiledModule: Promise.resolve(module),
      hardwareConcurrency: 4,
      onOrderedResult: (res) => {
        received.push(res);
      },
      workerFactory: () => {
        const myIndex = workerSeq++;
        let quant: Awaited<ReturnType<typeof createGifScalarQuantizer>> | null = null;
        let gPal: number[][] | null = null;
        const fakeWorker = {
          onmessage: null as ((event: MessageEvent) => void) | null,
          onerror: null as ((event: ErrorEvent) => void) | null,
          terminate: vi.fn(() => {
            quant = null;
          }),
          postMessage(msg: Record<string, unknown>) {
            if (msg.type === 'gif-init') {
              void createGifScalarQuantizer(
                () => undefined,
                () => undefined,
                undefined,
                undefined,
                Promise.resolve(msg.module as WebAssembly.Module)
              ).then((q) => {
                quant = q;
                fakeWorker.onmessage?.({
                  data: { type: 'gif-init-ok', id: msg.id, wasmCapacity: 3 * 1024 * 1024 },
                } as MessageEvent);
              });
            } else if (msg.type === 'gif-global') {
              gPal = (msg.palette as number[][] | null) ?? null;
            } else if (msg.type === 'gif-encode') {
              const rgba = msg.rgbaData as Uint8Array;
              const exact = rgba.subarray(0, width * height * 4);
              quant!.prepare(exact, width, height, msg.ditherStrength as number);
              const rawPalette = quant!.quantizePrepared(msg.maxColors as number);
              const indexed = quant!.mapPalette(exact, rawPalette);
              const compact = compactIndexedPalette(indexed, rawPalette);
              const useGlobalPalette =
                gPal !== null && remapToGifGlobalPalette(indexed, compact.palette, gPal);
              const activePal = useGlobalPalette ? gPal! : compact.palette;
              const depth = gifColorDepth(activePal.length);
              const compressed = quant!.compress(indexed, depth).slice();
              const delayMs = myIndex === 0 ? 15 : 0;
              setTimeout(() => {
                fakeWorker.onmessage?.({
                  data: {
                    type: 'gif-encoded',
                    id: msg.id,
                    indexed,
                    palette: compact.palette,
                    colorHash: compact.colorHash,
                    compressed,
                    depth,
                    useGlobalPalette,
                    wasmCapacity: 3 * 1024 * 1024,
                    recycledBuffer: rgba.buffer.slice(0),
                  },
                } as MessageEvent);
              }, delayMs);
            } else if (msg.type === 'gif-retire') {
              quant = null;
            }
          },
        };
        return fakeWorker as unknown as Worker;
      },
    });

    expect(pool).not.toBeNull();
    try {
      for (let i = 0; i < frames.length; i++) {
        const pooled = globalBufferPool.acquire(width * height * 4);
        pooled.set(frames[i]!, 0);
        await pool!.submitFrame(pooled, width, height, 64, 8, i, {
          startUs: i * 50_000,
          endUs: (i + 1) * 50_000,
        });
      }
      await pool!.flush();
      expect(globalBufferPool.totalActiveMemory).toBe(0);
      expect(received.map((r) => r.frameNum)).toEqual([0, 1, 2, 3]);
      expect(
        sameExpandedGifPixels(
          received[0]!.indexed,
          received[0]!.palette,
          received[0]!.colorHash,
          received[1]!.indexed,
          received[1]!.useGlobalPalette ? pool!.currentGlobalPalette! : received[1]!.palette,
          received[1]!.colorHash
        )
      ).toBe(true);

      const parallelWriter = new OwnedGifWriter(
        4096,
        1024 * 1024,
        () => undefined,
        () => {
          throw new Error('Should use precompressed frames');
        }
      );
      for (const r of received) {
        parallelWriter.writeCompressedFrame(r.compressed, width * height, width, height, {
          ...(r.useGlobalPalette ? {} : { palette: r.palette }),
          colorDepth: r.depth,
          delay: 50,
        });
      }
      parallelWriter.finish();
      expect(parallelWriter.bytes()).toEqual(serialBytes);
    } finally {
      pool?.retire();
    }
  });

  it('returns null and falls back cleanly when worker init fails or memory refuses', async () => {
    const module = new WebAssembly.Module(gifWasmBytes);
    const refused = await GifWorkerPool.create({
      width: 64,
      height: 64,
      estimatedFrames: 10,
      assertMemory: () => {
        throw new Error('memory limit');
      },
      precompiledModule: Promise.resolve(module),
      hardwareConcurrency: 4,
      onOrderedResult: () => undefined,
    });
    expect(refused).toBeNull();

    const failed = await GifWorkerPool.create({
      width: 16,
      height: 16,
      estimatedFrames: 10,
      assertMemory: () => undefined,
      precompiledModule: Promise.resolve(module),
      hardwareConcurrency: 4,
      onOrderedResult: () => undefined,
      workerFactory: () => {
        const fakeWorker = {
          onmessage: null as ((event: MessageEvent) => void) | null,
          onerror: null as ((event: ErrorEvent) => void) | null,
          terminate: vi.fn(),
          postMessage(msg: Record<string, unknown>) {
            if (msg.type === 'gif-init') {
              fakeWorker.onmessage?.({
                data: { type: 'gif-error', id: msg.id, error: 'init boom' },
              } as MessageEvent);
            }
          },
        };
        return fakeWorker as unknown as Worker;
      },
    });
    expect(failed).toBeNull();
  });
});
