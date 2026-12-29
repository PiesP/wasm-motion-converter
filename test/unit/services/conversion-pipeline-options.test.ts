// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import type { ConversionRequest } from '@t/conversion-types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const mocks = vi.hoisted(() => ({
  createWorkerPool: vi.fn(),
  demuxVideo: vi.fn(),
  disposeWorkerPool: vi.fn(),
  getOptimalWorkerCount: vi.fn(),
  encodeGif: vi.fn(),
  encodeWebp: vi.fn(),
  encodeWebpOffscreen: vi.fn(),
}));

vi.mock('@utils/logger', () => ({
  logger: {
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    performance: vi.fn(),
    warn: vi.fn(),
  },
}));
vi.mock('@services/demuxer-service', () => ({
  demuxVideo: mocks.demuxVideo,
}));

const demuxResult = {
  chunks: [],
  config: { codec: 'vp09.00.10.08', codedWidth: 16, codedHeight: 16 },
  dispose: vi.fn(),
  duration: 1,
  framerate: 30,
  sourceTotalMs: 1000,
  totalFrames: 30,
};
vi.mock('@services/gif-encoder-service', () => ({ encodeGif: mocks.encodeGif }));
vi.mock('@services/webp-encoder-service', () => ({ encodeWebpOwned: mocks.encodeWebp }));
vi.mock('@services/offscreen-webp-encoder', () => ({
  encodeWebpOffscreen: mocks.encodeWebpOffscreen,
}));
vi.mock('@services/worker-pool', () => ({
  createWorkerPool: mocks.createWorkerPool,
  disposeWorkerPool: mocks.disposeWorkerPool,
  WebpWorkerPool: { getOptimalWorkerCount: mocks.getOptimalWorkerCount },
}));

import { runConversionPipeline } from '@services/conversion-pipeline';
import { getLastConversionProfileReport } from '@services/conversion-profile-store';
import * as decoderService from '@services/decoder-service';
import { getOwnedVp8ModuleBytes, ownedVp8ModuleState } from '@services/owned-vp8-module-state';
import {
  WebpFrameMemoryLimitError,
  WebpParallelMemoryLimitError,
} from '@services/webp-parallel-memory-limit-error';

const baseRequest: ConversionRequest = {
  inputBuffer: new ArrayBuffer(8),
  fileName: 'test.webm',
  format: 'gif',
  quality: 'medium',
  scale: 1,
  trimStart: 0,
  trimEnd: 0,
  maxMemoryMB: 512,
  smartFrameSkip: 'adaptive',
  playCount: 3,
};

function stubCanvasWebpSupport(): void {
  class FakeOffscreenCanvas {
    getContext(): object {
      return { fillStyle: '', fillRect() {} };
    }
    async convertToBlob(): Promise<Blob> {
      const frame = new Uint8Array([0x10, 0, 0, 0x9d, 0x01, 0x2a, 2, 0, 2, 0]);
      const webp = new Uint8Array(20 + frame.length);
      webp.set([0x52, 0x49, 0x46, 0x46], 0);
      webp.set([0x57, 0x45, 0x42, 0x50], 8);
      webp.set([0x56, 0x50, 0x38, 0x20], 12);
      const view = new DataView(webp.buffer);
      view.setUint32(4, webp.length - 8, true);
      view.setUint32(16, frame.length, true);
      webp.set(frame, 20);
      return new Blob([webp], { type: 'image/webp' });
    }
  }
  vi.stubGlobal('OffscreenCanvas', FakeOffscreenCanvas);
}

beforeEach(() => {
  demuxResult.dispose.mockClear();
  mocks.demuxVideo.mockReset().mockResolvedValue(demuxResult);
  mocks.createWorkerPool.mockReset().mockReturnValue(null);
  mocks.getOptimalWorkerCount.mockReset().mockReturnValue(1);
  mocks.encodeGif.mockReset().mockResolvedValue(new Uint8Array([1, 2, 3]));
  mocks.encodeWebp.mockReset().mockResolvedValue(new Uint8Array([1, 2, 3]));
  mocks.encodeWebpOffscreen.mockReset().mockResolvedValue(new Uint8Array([1, 2, 3]));
  mocks.disposeWorkerPool.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('main conversion pipeline encoder options', () => {
  it('routes above-cap half-scale GIF dimensions to the bounded encoder', async () => {
    mocks.demuxVideo.mockResolvedValueOnce({
      ...demuxResult,
      config: { ...demuxResult.config, codedWidth: 4096, codedHeight: 2504 },
    });
    await runConversionPipeline({ ...baseRequest, scale: 0.5, smartFrameSkip: 'off' }, vi.fn());
    expect(mocks.encodeGif.mock.calls[0]?.[1]).toMatchObject({
      width: 4096,
      height: 2504,
      scale: 0.5,
    });
    expect(demuxResult.dispose).toHaveBeenCalledOnce();
  });

  it('waits abortably before demux and drops cached VP8 source on Canvas selection', async () => {
    const loader = Promise.withResolvers<void>();
    ownedVp8ModuleState.loaderIdle = loader.promise;
    ownedVp8ModuleState.loadBytes = 740_651;
    const request = { ...baseRequest, format: 'webp' as const };
    const controller = new AbortController();
    try {
      stubCanvasWebpSupport();
      vi.stubGlobal('Worker', undefined);
      const stopped = runConversionPipeline(request, vi.fn(), controller.signal);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(mocks.demuxVideo).not.toHaveBeenCalled();
      controller.abort();
      await expect(stopped).rejects.toMatchObject({ name: 'OwnedVp8CancelledError' });

      const next = runConversionPipeline(request, vi.fn());
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(mocks.demuxVideo).not.toHaveBeenCalled();
      mocks.encodeWebpOffscreen.mockImplementationOnce(async () => {
        expect(getOwnedVp8ModuleBytes()).toBe(0);
        return new Uint8Array([1, 2, 3]);
      });
      const binary = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
      ownedVp8ModuleState.cache = {
        module: new WebAssembly.Module(binary),
        initialPages: 0,
        sourceBytes: binary.byteLength,
      };
      ownedVp8ModuleState.loadBytes = 0;
      ownedVp8ModuleState.loaderIdle = undefined;
      loader.resolve();
      await next;
      expect(mocks.demuxVideo).toHaveBeenCalledOnce();
      expect(mocks.encodeWebpOffscreen).toHaveBeenCalledOnce();
      expect(mocks.encodeWebp).not.toHaveBeenCalled();
    } finally {
      ownedVp8ModuleState.cache = undefined;
      ownedVp8ModuleState.loadBytes = 0;
      ownedVp8ModuleState.loaderIdle = undefined;
      loader.resolve();
    }
  });

  it('passes the request-owned metadata to demux and permits programmatic omission', async () => {
    const preComputedMetadata = {
      config: { codec: 'vp09.00.10.08', codedWidth: 16, codedHeight: 16 },
      duration: 0,
      framerate: 0,
      rotation: 0 as const,
    };
    await runConversionPipeline({ ...baseRequest, preComputedMetadata }, vi.fn());
    expect(mocks.demuxVideo.mock.calls[0]?.[1]).toBe(preComputedMetadata);

    await runConversionPipeline(baseRequest, vi.fn());
    expect(mocks.demuxVideo.mock.calls[1]?.[1]).toBeUndefined();
  });

  it.each(['gif', 'webp-owned-vp8', 'webp-canvas'] as const)(
    'forwards independent normal, pressure, and explicit-gap policies to %s',
    async (route) => {
      if (route === 'webp-canvas') {
        stubCanvasWebpSupport();
        vi.stubGlobal('Worker', undefined);
      }
      await runConversionPipeline(
        {
          ...baseRequest,
          format: route === 'gif' ? 'gif' : 'webp',
          forceDecimation: 2,
          memoryPressureCadenceRatio: 4.2,
        },
        vi.fn()
      );
      const encoder =
        route === 'gif'
          ? mocks.encodeGif
          : route === 'webp-canvas'
            ? mocks.encodeWebpOffscreen
            : mocks.encodeWebp;
      expect(encoder).toHaveBeenCalledOnce();
      expect(encoder.mock.calls[0]?.[1]).toEqual(
        expect.objectContaining({
          frameDecimation: 2,
          minimumSourceFrameGap: 2,
          pressureCadenceRatio: 4.2,
        })
      );
    }
  );
  it('keeps decode ETA unknown when a measurable stream has no total-frame estimate', async () => {
    let elapsedMs = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => elapsedMs);
    mocks.demuxVideo.mockResolvedValueOnce({ ...demuxResult, totalFrames: 0 });
    mocks.encodeGif.mockImplementationOnce(async (_demux, options) => {
      elapsedMs = 1_000;
      options.onFrameDecoded?.(1, 0);
      options.onEncodingComplete?.({
        consumedChunks: 1,
        decodedFrames: 1,
        selectedFrames: 1,
        encodedFrames: 1,
        emittedFrames: 1,
      });
      return new Uint8Array([1, 2, 3]);
    });
    const onProgress = vi.fn();
    try {
      await runConversionPipeline(baseRequest, onProgress);
      const progress = onProgress.mock.calls.map(([update]) => update);
      const decoding = progress.find((update) => update.phase === 'decoding');
      expect(decoding).toMatchObject({
        decodedFrames: 1,
        currentFrame: 1,
        totalFrames: 0,
        etaSeconds: null,
      });
      expect(decoding.fps).toBeGreaterThan(0);
      expect(Number.isFinite(decoding.fps)).toBe(true);
      expect(decoding.progress).toBeLessThan(100);
      expect(progress.at(-1)).toMatchObject({
        phase: 'assembling',
        progress: 100,
        decodedFrames: 1,
        emittedFrames: 1,
      });
    } finally {
      clock.mockRestore();
    }
  });

  it.each(['gif-main', 'webp-serial-canvas', 'webp-owned-vp8'] as const)(
    'reports finite decode rates and exact terminal counters on %s',
    async (route) => {
      if (route === 'webp-serial-canvas') {
        stubCanvasWebpSupport();
        vi.stubGlobal('Worker', undefined);
      } else if (route === 'webp-owned-vp8') {
        vi.stubGlobal('OffscreenCanvas', undefined);
        vi.stubGlobal('Worker', undefined);
      }
      let elapsedMs = 0;
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => elapsedMs);
      mocks.demuxVideo.mockResolvedValueOnce({ ...demuxResult, totalFrames: 13 });
      const encoder =
        route === 'gif-main'
          ? mocks.encodeGif
          : route === 'webp-serial-canvas'
            ? mocks.encodeWebpOffscreen
            : mocks.encodeWebp;
      encoder.mockImplementationOnce(async (_demux, options) => {
        for (const [time, count] of [
          [100, 1],
          [250, 7],
          [450, 13],
        ] as const) {
          elapsedMs = time;
          options.onFrameDecoded?.(count, 13);
        }
        options.onEncodingComplete?.({
          consumedChunks: 13,
          decodedFrames: 13,
          selectedFrames: 5,
          encodedFrames: 3,
          emittedFrames: 2,
          ...(route === 'gif-main'
            ? {
                gifRetainedMappedFrames: 3,
                gifRetainedImageDataWrites: 2,
                gifRetainedWasmCapacityBytes: 65_536,
              }
            : {}),
        });
        return new Uint8Array([1, 2, 3]);
      });
      const onProgress = vi.fn();
      try {
        await runConversionPipeline(
          { ...baseRequest, format: route === 'gif-main' ? 'gif' : 'webp' },
          onProgress
        );
        const progress = onProgress.mock.calls.map(([update]) => update);
        const decoding = progress.filter((update) => update.phase === 'decoding');
        expect(decoding.map((update) => update.decodedFrames)).toEqual([1, 7, 13]);
        expect(decoding.at(-1)?.etaSeconds).toBeNull();
        for (const update of decoding.slice(0, -1)) {
          expect(Number.isFinite(update.etaSeconds)).toBe(true);
          expect(update.etaSeconds).toBeGreaterThan(0);
        }
        for (const update of decoding) {
          expect(Number.isFinite(update.fps)).toBe(true);
          expect(update.fps).toBeGreaterThan(0);
          expect(update.progress).toBeLessThan(100);
        }
        expect(progress.at(-1)).toMatchObject({
          phase: 'assembling',
          progress: 100,
          decodedFrames: 13,
          selectedFrames: 5,
          encodedFrames: 3,
          emittedFrames: 2,
          currentFrame: 13,
          outputFrames: 2,
          ...(route === 'gif-main'
            ? {
                gifRetainedMappedFrames: 3,
                gifRetainedImageDataWrites: 2,
                gifRetainedWasmCapacityBytes: 65_536,
              }
            : {}),
        });
        expect(getLastConversionProfileReport()?.encoderRoute).toBe(route);
      } finally {
        clock.mockRestore();
      }
    }
  );

  it('retains the latest completed development profile for diagnostics', async () => {
    await runConversionPipeline(baseRequest, vi.fn());

    expect(getLastConversionProfileReport()).not.toBeNull();
  });

  it('forwards smartFrameSkip to the GIF encoder', async () => {
    await runConversionPipeline(baseRequest, vi.fn());

    expect(mocks.encodeGif).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        assertAdditionalMemoryBytes: expect.any(Function),
        maxFrames: 9000,
        maxOutputBytes: 268435456,
        smartFrameSkip: 'adaptive',
        playCount: 3,
      }),
      undefined
    );
  });

  it('uses rotated display dimensions on the main-thread pipeline', async () => {
    mocks.demuxVideo.mockResolvedValueOnce({
      ...demuxResult,
      config: { codec: 'avc1.640028', codedWidth: 80, codedHeight: 48 },
      rotation: 270,
    });

    await runConversionPipeline(baseRequest, vi.fn());

    expect(mocks.encodeGif).toHaveBeenCalledWith(
      expect.objectContaining({ rotation: 270 }),
      expect.objectContaining({ width: 48, height: 80 }),
      undefined
    );
  });

  it('enforces the aggregate GIF memory budget on the main-thread fallback', async () => {
    mocks.encodeGif.mockImplementationOnce(async (_demux, options) => {
      options.assertAdditionalMemoryBytes(461 * 1024 * 1024);
      return new Uint8Array([1, 2, 3]);
    });

    await expect(runConversionPipeline(baseRequest, vi.fn())).rejects.toMatchObject({
      name: 'ConversionMemoryLimitError',
      code: 'OUT_OF_MEMORY',
      message: expect.stringContaining('Main-thread memory estimate reached'),
    });
    expect(demuxResult.dispose).toHaveBeenCalledOnce();
  });

  it('forwards cancellation to demuxing', async () => {
    const signal = new AbortController().signal;

    await runConversionPipeline(baseRequest, vi.fn(), signal);

    expect(mocks.demuxVideo).toHaveBeenCalledWith(
      baseRequest,
      undefined,
      expect.any(Function),
      signal
    );
  });

  it('disposes the demux stream after conversion', async () => {
    await runConversionPipeline(baseRequest, vi.fn());

    expect(demuxResult.dispose).toHaveBeenCalledOnce();
  });

  it('rejects hostile decoded dimensions before encoding and releases pipeline resources', async () => {
    const dispose = vi.fn();
    const onProgress = vi.fn();
    mocks.demuxVideo.mockResolvedValueOnce({
      ...demuxResult,
      config: {
        codec: 'vp09.00.30.08.01.02.02.02.00',
        codedWidth: 520,
        codedHeight: 520,
        displayAspectWidth: 52_000,
        displayAspectHeight: 520,
      },
      dispose,
    });

    await expect(runConversionPipeline(baseRequest, onProgress)).rejects.toThrow(
      'Unable to determine video dimensions'
    );

    expect(mocks.encodeGif).not.toHaveBeenCalled();
    expect(mocks.encodeWebp).not.toHaveBeenCalled();
    expect(mocks.encodeWebpOffscreen).not.toHaveBeenCalled();
    expect(onProgress).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledOnce();
    expect(mocks.disposeWorkerPool).toHaveBeenCalledOnce();
  });

  it('returns only the encoder view bytes in a fresh ArrayBuffer', async () => {
    const backing = new Uint8Array([9, 1, 2, 3, 9]);
    mocks.encodeGif.mockResolvedValue(backing.subarray(1, 4));

    const result = await runConversionPipeline(baseRequest, vi.fn());

    expect(Array.from(new Uint8Array(result))).toEqual([1, 2, 3]);
    expect(result).not.toBe(backing.buffer);
  });

  it('reuses a WebP encoder buffer when its view covers the entire allocation', async () => {
    const encoded = new Uint8Array([1, 2, 3]);
    mocks.encodeWebp.mockResolvedValue(encoded);

    const result = await runConversionPipeline({ ...baseRequest, format: 'webp' }, vi.fn());

    expect(result).toBe(encoded.buffer);
  });

  it('forwards smartFrameSkip to the wasm WebP fallback', async () => {
    await runConversionPipeline({ ...baseRequest, format: 'webp' }, vi.fn());

    expect(mocks.encodeWebp).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        maxFrames: 9000,
        maxOutputBytes: 100663296,
        smartFrameSkip: 'adaptive',
        playCount: 3,
      }),
      expect.anything(),
      undefined
    );
  });

  it('forwards smartFrameSkip to the OffscreenCanvas WebP fallback', async () => {
    stubCanvasWebpSupport();
    vi.stubGlobal('Worker', undefined);

    await runConversionPipeline({ ...baseRequest, format: 'webp' }, vi.fn());

    expect(mocks.encodeWebpOffscreen).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        maxFrames: 9000,
        maxOutputBytes: 100663296,
        smartFrameSkip: 'adaptive',
        playCount: 3,
      }),
      expect.anything(),
      undefined
    );
  });

  it('uses wasm WebP when OffscreenCanvas lacks a 2D context', async () => {
    class PartialOffscreenCanvas {
      readonly convertToBlob = vi.fn();
      getContext(): null {
        return null;
      }
    }
    vi.stubGlobal('OffscreenCanvas', PartialOffscreenCanvas);
    vi.stubGlobal('Worker', undefined);

    await runConversionPipeline({ ...baseRequest, format: 'webp' }, vi.fn());

    expect(mocks.encodeWebpOffscreen).not.toHaveBeenCalled();
    expect(mocks.encodeWebp).toHaveBeenCalledOnce();
  });

  it('offers a single-task recovery for parallel frame budget failures and publishes the same bytes', async () => {
    stubCanvasWebpSupport();
    vi.stubGlobal('Worker', class {});
    const frameFailure = new WebpFrameMemoryLimitError('WebP frame memory test failure');
    const makePool = (workerCount: number) => ({
      activeWorkers: workerCount,
      encode: async ({ id }: { id: number }) => ({
        id,
        bitstream: Uint8Array.of(0x10, 0, 0, 0x9d, 1, 0x2a, 16, 0, 16, 0),
      }),
    });
    mocks.getOptimalWorkerCount.mockReturnValueOnce(2);
    mocks.createWorkerPool.mockImplementation(makePool);
    const decode = vi
      .spyOn(decoderService, 'decodeFrames')
      .mockRejectedValueOnce(frameFailure)
      .mockImplementation(async (_demux, options) => {
        await options.onFrameAvailable(new Uint8Array(16 * 16 * 4), 100, 0, undefined, {
          startUs: 0,
          endUs: 100_000,
        });
        return {
          totalInputFrames: 1,
          consumedChunks: 1,
          decodedFrames: 1,
          selectedFrames: 1,
          duplicateTimestamps: 0,
          presentationEndUs: 100_000,
          skippedByDecimation: 0,
          smartSkipped: 0,
          sourceTotalMs: 100,
          outputTotalMs: 100,
          tailAccumulatedMs: 0,
        };
      });
    try {
      const request = { ...baseRequest, format: 'webp' as const };
      const failed = runConversionPipeline(request, vi.fn());
      await expect(failed).rejects.toBeInstanceOf(WebpParallelMemoryLimitError);
      await expect(failed).rejects.toMatchObject({ cause: frameFailure });
      expect(mocks.createWorkerPool).toHaveBeenCalledWith(2);
      expect(mocks.disposeWorkerPool).toHaveBeenCalledOnce();
      const original = await runConversionPipeline(request, vi.fn());
      expect(original).toBeInstanceOf(ArrayBuffer);
      const recovered = await runConversionPipeline(
        { ...request, parallelWebpOutput: 'blob', singleWebpTask: true },
        vi.fn()
      );
      if (!(recovered instanceof Blob)) throw new Error('Expected the WebP mux Blob');
      expect(recovered.type).toBe('image/webp');
      expect(await recovered.arrayBuffer()).toEqual(original);
      expect(mocks.createWorkerPool).toHaveBeenLastCalledWith(1);
      expect(decode.mock.lastCall?.[1]).toMatchObject({ stagedCopyLookahead: false });
      expect(decode.mock.lastCall?.[1].frameMemoryBudget?.maxOutstandingTasks).toBe(1);
    } finally {
      decode.mockRestore();
    }
  });

  it('creates only one memory-safe RGBA Worker for full-resolution 4K WebP', async () => {
    stubCanvasWebpSupport();
    vi.stubGlobal('Worker', class {});
    mocks.demuxVideo.mockResolvedValueOnce({
      ...demuxResult,
      config: { codec: 'avc1.640033', codedWidth: 3840, codedHeight: 2160 },
      totalFrames: 1,
    });

    await runConversionPipeline({ ...baseRequest, format: 'webp' }, vi.fn());

    expect(mocks.createWorkerPool).toHaveBeenCalledWith(1);
    expect(mocks.encodeWebpOffscreen).toHaveBeenCalledOnce();
    expect(mocks.encodeWebp).not.toHaveBeenCalled();
  });
});
