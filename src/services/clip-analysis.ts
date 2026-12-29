// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import type { VideoMetadata } from '@t/conversion-types';
import { secondsToMicroseconds } from '@utils/trim-time';

import { globalBufferPool } from './buffer-pool';
import { findReturns, suggestRate, type MotionSample } from './clip-motion';
import { decodeFrames } from './decoder-service';
import { demuxVideo } from './demuxer-service';
import { computeMotionSignature } from './frame-utils';
import { copyOwnedInputIndex } from './owned-input-index-cache';

export interface Clip {
  file: File;
  metadata: VideoMetadata;
  start: number;
  end: number;
  signal: AbortSignal;
  progress: (percent: number) => void;
}

const US = 1_000_000;
const MAX_SAMPLES = 720;

async function readWindow(
  clip: Clip,
  start: number,
  end: number,
  capacity: number,
  stepping = false
) {
  const { file, metadata, signal } = clip;
  signal.throwIfAborted();
  const demux = await demuxVideo(
    {
      inputBlob: file,
      fileName: file.name,
      format: 'webp',
      scale: 1,
      quality: 'low',
      maxMemoryMB: 128,
      trimStart: start / US,
      trimEnd: end / US,
      indexSnapshot:
        copyOwnedInputIndex(file, metadata.config?.description?.byteLength ?? 0, start / US) ??
        undefined,
    },
    metadata,
    undefined,
    signal
  );
  const frames: MotionSample[] = [];
  const timestamps: number[] = [];
  let origin: number | undefined;
  try {
    await decodeFrames(
      demux,
      {
        width: 64,
        height: 48,
        maxInputChunks: capacity + 480,
        onSourceTimestamp(timestamp, visibleStart) {
          origin ??= visibleStart;
          if (timestamps.length >= capacity)
            throw new RangeError('Clip analysis frame limit reached');
          timestamps.push(timestamp);
        },
        onFrameAvailable(pixels, _duration, _index, _handoff, interval) {
          try {
            signal.throwIfAborted();
            if (!stepping && origin !== undefined) {
              frames.push({
                time: origin + interval.startUs,
                rgb: computeMotionSignature(pixels, 64, 48).means,
              });
            }
            const time = (origin ?? start) + interval.endUs;
            clip.progress(
              Math.min(99, Math.floor(((time - clip.start) * 100) / (clip.end - clip.start)))
            );
          } finally {
            globalBufferPool.release(pixels);
          }
        },
      },
      signal
    );
    signal.throwIfAborted();
    return { frames, timestamps };
  } finally {
    demux.dispose?.();
  }
}

export async function stepEndpoint(clip: Clip, boundary: 'start' | 'end', direction: 1 | -1) {
  const point = boundary === 'start' ? clip.start : clip.end;
  const duration = secondsToMicroseconds(clip.metadata.duration);
  const from = direction === 1 ? point : Math.max(0, point - US);
  const to = direction === 1 ? Math.min(duration, point + US) : point;
  if (from >= to) return null;
  const { timestamps } = await readWindow(clip, from, to, 256, true);
  if (to === duration) timestamps.push(duration);
  const next =
    direction === 1 ? timestamps.find((t) => t > point) : timestamps.findLast((t) => t < point);
  if (
    next === undefined ||
    next < 0 ||
    (boundary === 'start' ? next >= clip.end : next <= clip.start)
  )
    return null;
  return next / US;
}

export async function searchLoops(clip: Clip) {
  const end = Math.min(
    clip.end,
    clip.start +
      Math.min(12 * US, Math.floor((US * (MAX_SAMPLES - 2)) / Math.max(1, clip.metadata.framerate)))
  );
  const { frames } = await readWindow(clip, clip.start, end, MAX_SAMPLES);
  return { ends: findReturns(frames), end };
}

export async function analyzeRate(clip: Clip, rates: readonly number[]) {
  const length = clip.end - clip.start;
  const partial = length > 4 * US;
  const starts = partial
    ? [clip.start, clip.start + Math.floor((length - US) / 2), clip.end - US]
    : [clip.start];
  const windows: MotionSample[][] = [];
  for (const start of starts) {
    const { frames } = await readWindow(
      clip,
      start,
      partial ? start + US : clip.end,
      MAX_SAMPLES / starts.length
    );
    windows.push(frames);
  }
  return { rate: suggestRate(windows, rates), partial };
}
