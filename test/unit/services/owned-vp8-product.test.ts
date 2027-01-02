// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { readFileSync } from 'node:fs';

import { globalBufferPool } from '@services/buffer-pool';
import { WebpFrameMemoryBudget } from '@services/frame-memory';
import { createOwnedVp8Encoder, instantiateOwnedVp8FromModule } from '@services/owned-vp8-core';
import { OwnedVp8MemoryBroker } from '@services/owned-vp8-memory';
import { OwnedVp8WorkerPool, type OwnedVp8OrderedResult } from '@services/owned-vp8-worker-pool';
import { StreamingWebpMuxer } from '@services/streaming-webp-encoder';
import { encodeWebpOwned } from '@services/webp-encoder-service';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

const wasm = readFileSync(new URL('../../../crates/owned-vp8/owned-vp8.wasm', import.meta.url));
const decoder = vi.hoisted(() => ({ options: null as Record<string, unknown> | null }));

vi.mock('@services/decoder-service', () => ({
  decodeFrames: vi.fn().mockImplementation(async (_demux, options) => {
    decoder.options = options;
    for (let frame = 0; frame < 2; frame++) {
      const pixels = globalBufferPool.acquire(8 * 8 * 4);
      pixels.fill(frame === 0 ? 30 : 180, 0, 8 * 8 * 4);
      const target = await options.frameMemoryBudget.acquireTarget();
      await options.onFrameAvailable(
        pixels,
        50,
        frame,
        options.frameMemoryBudget.createHandoff(target),
        { startUs: frame * 50_000, endUs: (frame + 1) * 50_000 }
      );
      expect(target.isReleased).toBe(true);
    }
    return {
      totalInputFrames: 2,
      skippedByDecimation: 0,
      smartSkipped: 0,
      consumedChunks: 2,
      selectedFrames: 2,
      presentationEndUs: 100_000,
    };
  }),
}));

function fixture() {
  const demux = {
    chunks: [],
    config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
    duration: 0.1,
    framerate: 20,
    sourceTotalMs: 100,
    totalFrames: 2,
    inputBufferBytes: 0,
  };
  const options = {
    width: 8,
    height: 8,
    quality: 'low' as const,
    scale: 1,
    onEncodingComplete: vi.fn(),
    assertOwnedVp8AdditionalMemoryBytes: vi.fn(),
  };
  return { demux, options };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  globalBufferPool.clear();
});

describe('owned VP8 product software route', () => {
  it('encodes through ABI2, retains presentation timing, and reports exact execution', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(Uint8Array.from(wasm).buffer, {
        headers: { 'content-type': 'application/wasm' },
      })
    );
    vi.stubGlobal('fetch', fetchMock);
    const { demux, options } = fixture();
    const complete = options.onEncodingComplete;
    const first = await encodeWebpOwned(demux, options);
    const second = await encodeWebpOwned(demux, options);
    expect(first).toEqual(second);
    expect(Array.from(first.subarray(0, 4))).toEqual([82, 73, 70, 70]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(decoder.options).toEqual(
      expect.objectContaining({
        pixelFormat: 'rgba',
        skipAlphaNormalization: true,
        stagedCopyLookahead: false,
      })
    );
    expect(complete).toHaveBeenLastCalledWith(
      expect.objectContaining({
        consumedChunks: 2,
        encodedFrames: 2,
        emittedFrames: 2,
        ownedVp8Frames: 2,
        ownedVp8Steps: expect.any(Number),
        ownedVp8PeakActualLinearCapacityBytes: expect.any(Number),
      })
    );
    expect(complete.mock.lastCall?.[0].ownedVp8Steps).toBeGreaterThan(0);
    expect(options.assertOwnedVp8AdditionalMemoryBytes).toHaveBeenCalled();
  });

  it.each(['resolve', 'reject'])(
    'retains the final copy charge until late %s after Stop',
    async (outcome) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(() =>
          Promise.resolve(
            new Response(Uint8Array.from(wasm).buffer, {
              headers: { 'content-type': 'application/wasm' },
            })
          )
        )
      );
      const { demux, options } = fixture();
      const copy = Promise.withResolvers<ArrayBuffer>();
      const entered = Promise.withResolvers<void>();
      vi.spyOn(Blob.prototype, 'arrayBuffer').mockImplementationOnce(() => {
        entered.resolve();
        return copy.promise;
      });
      const cancel = new AbortController();
      const pending = encodeWebpOwned(demux, options, undefined, cancel.signal);
      await entered.promise;
      cancel.abort();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(options.onEncodingComplete).not.toHaveBeenCalled();
      // Another broker cannot take the pool while the Blob still owns the bytes.
      await expect(encodeWebpOwned(demux, options)).rejects.toThrow(
        'growth guard already installed'
      );
      if (outcome === 'resolve') {
        copy.resolve(new ArrayBuffer(1));
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      } else {
        const error = new Error('late output copy failure');
        copy.reject(error);
        await expect(pending).rejects.toBe(error);
      }
      expect(options.onEncodingComplete).not.toHaveBeenCalled();
      await expect(encodeWebpOwned(demux, options)).resolves.toBeInstanceOf(Uint8Array);
      expect(options.onEncodingComplete).toHaveBeenCalledOnce();
    }
  );

  it('reorders out-of-order parallel worker results to match serial WebP bytes and falls back on init error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(Uint8Array.from(wasm).buffer, {
          headers: { 'content-type': 'application/wasm' },
        })
      )
    );
    const width = 16;
    const height = 16;
    const frames = [0, 1, 2, 3].map((idx) => {
      const buf = new Uint8Array(width * height * 3);
      buf.fill(idx * 50 + 20);
      return buf;
    });

    // Serial reference
    const serialMuxer = new StreamingWebpMuxer(width, height);
    const serialEncoder = await createOwnedVp8Encoder({
      accounting: {
        assertModuleLoad: () => undefined,
        reserve: () => undefined,
        release: () => undefined,
      },
    });
    for (let i = 0; i < frames.length; i++) {
      await serialEncoder.encode(
        frames[i]!,
        {
          width,
          height,
          stride: width * 3,
          layout: 4,
          quality: 75,
          outputLimit: 1024 * 1024,
          externalLiveBytes: width * height * 3,
          retainedOutputBytes: 0,
        },
        (raw) =>
          serialMuxer.addPresentationFrame(raw, { startUs: i * 50_000, endUs: (i + 1) * 50_000 })
      );
    }
    serialEncoder.retire();
    serialMuxer.finishPresentation(frames.length * 50_000);
    const serialBytes = await serialMuxer.finish();

    // Parallel pool with out-of-order delivery
    const parallelMuxer = new StreamingWebpMuxer(width, height);
    const budget = new WebpFrameMemoryBudget({
      codedWidth: width,
      codedHeight: height,
      displayWidth: width,
      displayHeight: height,
      targetWidth: width,
      targetHeight: height,
      workerCount: 2,
      sourceHeadroomFrames: 1,
      serialSoftware: false,
    });
    const demux = {
      chunks: [],
      config: { codec: 'vp09.00.10.08', codedWidth: width, codedHeight: height },
      duration: 0.2,
      framerate: 20,
      sourceTotalMs: 200,
      totalFrames: frames.length,
      inputBufferBytes: 0,
    };
    const broker = new OwnedVp8MemoryBroker(demux, budget, parallelMuxer, () => undefined);
    const ordered: OwnedVp8OrderedResult[] = [];
    let workerSeq = 0;
    const pool = await OwnedVp8WorkerPool.create({
      width,
      height,
      workerCount: 2,
      broker,
      onOrderedFrame: (result) => {
        ordered.push(result);
        parallelMuxer.addPresentationFrame(result.bitstream, result.timing);
      },
      workerFactory: () => {
        const myIndex = workerSeq++;
        let enc: Awaited<ReturnType<typeof instantiateOwnedVp8FromModule>> | null = null;
        const fakeWorker = {
          onmessage: null as ((event: MessageEvent) => void) | null,
          onerror: null as ((event: ErrorEvent) => void) | null,
          terminate: vi.fn(() => enc?.retire()),
          postMessage(msg: Record<string, unknown>) {
            if (msg.type === 'vp8-init') {
              void instantiateOwnedVp8FromModule(
                {
                  module: msg.module as WebAssembly.Module,
                  initialPages: msg.initialPages as number,
                  sourceBytes: 0,
                },
                {
                  accounting: {
                    assertModuleLoad: () => undefined,
                    reserve: () => undefined,
                    release: () => undefined,
                  },
                }
              ).then((e) => {
                enc = e;
                fakeWorker.onmessage?.({
                  data: { type: 'vp8-init-ok', id: msg.id, linearCapacityBytes: 2 * 1024 * 1024 },
                } as MessageEvent);
              });
            } else if (msg.type === 'vp8-encode') {
              const pixels = msg.pixels as Uint8Array;
              const delayMs = myIndex === 0 ? 15 : 0; // force out-of-order completion
              void enc!.encode(
                pixels.subarray(0, width * height * 3),
                {
                  width,
                  height,
                  stride: width * 3,
                  layout: 4,
                  quality: 75,
                  outputLimit: 1024 * 1024,
                  externalLiveBytes: pixels.buffer.byteLength,
                  retainedOutputBytes: 0,
                },
                (raw) => {
                  const copy = raw.slice();
                  setTimeout(() => {
                    fakeWorker.onmessage?.({
                      data: {
                        type: 'vp8-encoded',
                        id: msg.id,
                        bitstream: copy,
                        stats: {
                          frame: 1,
                          sourceCopyBytes: width * height * 3,
                          finalizedVp8Bytes: copy.byteLength,
                          hostOutputCopyReservedBytes: copy.byteLength,
                          actualLinearCapacityBytes: 2 * 1024 * 1024,
                          reservedLinearCapacityBytes: 2 * 1024 * 1024,
                          aggregateAdmittedBytes: 2 * 1024 * 1024,
                          steps: 10,
                          hostTaskYields: 0,
                        },
                        recycledBuffer: pixels.buffer.slice(0),
                      },
                    } as MessageEvent);
                  }, delayMs);
                }
              );
            } else if (msg.type === 'vp8-retire') {
              enc?.retire();
              enc = null;
            }
          },
        };
        return fakeWorker as unknown as Worker;
      },
    });
    expect(pool).not.toBeNull();
    try {
      for (let i = 0; i < frames.length; i++) {
        const pooled = globalBufferPool.acquire(width * height * 3);
        pooled.set(frames[i]!, 0);
        const target = await budget.acquireTarget();
        await pool!.submitFrame(
          pooled,
          target,
          { startUs: i * 50_000, endUs: (i + 1) * 50_000 },
          {
            width,
            height,
            stride: width * 3,
            layout: 4,
            quality: 75,
            outputLimit: 1024 * 1024,
            externalLiveBytes: pooled.buffer.byteLength,
            retainedOutputBytes: 0,
          }
        );
      }
      await pool!.flush();
      expect(globalBufferPool.totalActiveMemory).toBe(0);
      pool!.retire();
      parallelMuxer.finishPresentation(frames.length * 50_000);
      const parallelBytes = await parallelMuxer.finish();
      expect(ordered.map((r) => r.timing.startUs)).toEqual([0, 50_000, 100_000, 150_000]);
      expect(parallelBytes).toEqual(serialBytes);
    } finally {
      pool?.retire();
      broker.dispose();
      budget.dispose();
    }

    // Fallback returns null when worker init errors
    const fallbackBudget = new WebpFrameMemoryBudget({
      codedWidth: width,
      codedHeight: height,
      displayWidth: width,
      displayHeight: height,
      targetWidth: width,
      targetHeight: height,
      workerCount: 2,
      sourceHeadroomFrames: 1,
      serialSoftware: false,
    });
    const fallbackBroker = new OwnedVp8MemoryBroker(
      demux,
      fallbackBudget,
      new StreamingWebpMuxer(width, height),
      () => undefined
    );
    try {
      const failed = await OwnedVp8WorkerPool.create({
        width,
        height,
        workerCount: 2,
        broker: fallbackBroker,
        onOrderedFrame: () => undefined,
        workerFactory: () => {
          const fakeWorker = {
            onmessage: null as ((event: MessageEvent) => void) | null,
            onerror: null as ((event: ErrorEvent) => void) | null,
            terminate: vi.fn(),
            postMessage(msg: Record<string, unknown>) {
              if (msg.type === 'vp8-init') {
                fakeWorker.onmessage?.({
                  data: { type: 'vp8-error', id: msg.id, error: 'boom' },
                } as MessageEvent);
              }
            },
          };
          return fakeWorker as unknown as Worker;
        },
      });
      expect(failed).toBeNull();
    } finally {
      fallbackBroker.dispose();
      fallbackBudget.dispose();
    }
  });
});
