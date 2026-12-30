// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import type { VideoMetadata } from '@t/conversion-types';
import { secondsToMicroseconds } from '@utils/trim-time';

import { globalBufferPool } from './buffer-pool';
import { findReturns, suggestRate, type MotionSample } from './clip-motion';
import { type DecodeOptions, decodeFrames, decodeTimestamps } from './decoder-service';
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
const MOTION_WIDTH = 64;
const MOTION_HEIGHT = 48;

async function readWindow(
  clip: Clip,
  start: number,
  end: number,
  capacity: number,
  mode: 'motion' | 'timestamps' = 'motion',
  progress = clip.progress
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
  let observed = 0;
  const reportProgress = (time: number) => {
    progress(Math.max(0, Math.min(99, Math.floor(((time - start) * 100) / (end - start)))));
  };
  const options = {
    width: MOTION_WIDTH,
    height: MOTION_HEIGHT,
    maxInputChunks: capacity + 480,
    onSourceTimestamp(timestamp: number, visibleStart: number, visibleEnd: number) {
      if (observed >= capacity) throw new RangeError('Clip analysis frame limit reached');
      observed++;
      origin ??= visibleStart;
      if (mode === 'timestamps') {
        timestamps.push(timestamp);
        reportProgress(visibleEnd);
      }
    },
  };
  const onFrameAvailable: DecodeOptions['onFrameAvailable'] = (
    pixels,
    _duration,
    _index,
    _handoff,
    interval
  ) => {
    try {
      signal.throwIfAborted();
      const visibleOrigin = origin ?? start;
      frames.push({
        time: visibleOrigin + interval.startUs,
        rgb: computeMotionSignature(pixels, MOTION_WIDTH, MOTION_HEIGHT).means,
      });
      reportProgress(visibleOrigin + interval.endUs);
    } finally {
      globalBufferPool.release(pixels);
    }
  };
  try {
    if (mode === 'timestamps') {
      await decodeTimestamps(demux, options, signal);
    } else {
      await decodeFrames(demux, { ...options, onFrameAvailable }, signal);
    }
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
  const { timestamps } = await readWindow(clip, from, to, 256, 'timestamps');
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
  for (const [index, start] of starts.entries()) {
    const { frames } = await readWindow(
      clip,
      start,
      partial ? start + US : clip.end,
      MAX_SAMPLES / starts.length,
      'motion',
      (percent) => clip.progress(Math.floor((index * 100 + percent) / starts.length))
    );
    windows.push(frames);
  }
  return { rate: suggestRate(windows, rates), partial };
}
