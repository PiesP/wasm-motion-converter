// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { globalBufferPool } from '@services/buffer-pool';
import { type Clip, analyzeRate, stepEndpoint } from '@services/clip-analysis';
import type { DecodeResult, decodeFrames, decodeTimestamps } from '@services/decoder-service';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const { decode, scan, demuxVideo, dispose } = vi.hoisted(() => ({
  decode: vi.fn<typeof decodeFrames>(),
  scan: vi.fn<typeof decodeTimestamps>(),
  demuxVideo: vi.fn(),
  dispose: vi.fn(),
}));
vi.mock('@services/decoder-service', () => ({
  decodeFrames: decode,
  decodeTimestamps: scan,
}));
vi.mock('@services/demuxer-service', () => ({ demuxVideo }));
vi.mock('@services/owned-input-index-cache', () => ({ copyOwnedInputIndex: () => undefined }));

const baseClip = () =>
  ({
    file: new File([], 'clip.mp4'),
    metadata: { width: 8, height: 8, duration: 12, codec: 'avc1', framerate: 4, bitrate: 200 },
    start: 5_000_000,
    end: 10_000_000,
    signal: new AbortController().signal,
    progress: vi.fn(),
  }) satisfies Clip;

function completedWindow(frameCount: number): DecodeResult {
  return {
    totalInputFrames: frameCount,
    consumedChunks: frameCount,
    decodedFrames: frameCount,
    selectedFrames: frameCount,
    duplicateTimestamps: 0,
    presentationEndUs: 1_000_000,
    skippedByDecimation: 0,
    smartSkipped: 0,
    sourceTotalMs: 1000,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('stepEndpoint', () => {
  it('uses the timestamp-only path and reports progress relative to the backward window', async () => {
    const clip = baseClip();
    demuxVideo.mockResolvedValue({ dispose });
    scan.mockImplementation(async (_demux, options) => {
      for (let index = 0; index < 4; index++) {
        const timestamp = 4_000_000 + index * 250_000;
        options.onSourceTimestamp(timestamp, timestamp, timestamp + 250_000);
      }
      return completedWindow(4);
    });

    await expect(stepEndpoint(clip, 'start', -1)).resolves.toBe(4.75);
    expect(demuxVideo).toHaveBeenCalledWith(
      expect.objectContaining({ inputBlob: clip.file, trimStart: 4, trimEnd: 5 }),
      clip.metadata,
      undefined,
      clip.signal
    );
    expect(clip.progress.mock.calls).toEqual([[25], [50], [75], [99]]);
    expect(decode).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledOnce();
  });
});

describe('analyzeRate', () => {
  it('advances progress across the sampled windows of a longer clip', async () => {
    const clip = baseClip();
    demuxVideo.mockImplementation(({ trimStart }: { trimStart: number }) => ({
      trimStartUs: trimStart * 1_000_000,
      dispose,
    }));
    decode.mockImplementation(async (demux, options) => {
      const origin = demux.trimStartUs ?? 0;
      for (let index = 0; index < 2; index++) {
        const startUs = index * 500_000;
        const endUs = startUs + 500_000;
        options.onSourceTimestamp?.(origin + startUs, origin + startUs, origin + endUs);
        const pixels = globalBufferPool.acquire(options.width * options.height * 3);
        pixels.fill(index);
        await options.onFrameAvailable(pixels, 500, index, undefined, { startUs, endUs });
      }
      return completedWindow(2);
    });

    await expect(analyzeRate(clip, [20, 30, 60])).resolves.toMatchObject({ partial: true });
    expect(demuxVideo.mock.calls.map(([options]) => [options.trimStart, options.trimEnd])).toEqual([
      [5, 6],
      [7, 8],
      [9, 10],
    ]);
    expect(clip.progress.mock.calls).toEqual([[16], [33], [50], [66], [83], [99]]);
    expect(scan).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledTimes(3);
  });
});
