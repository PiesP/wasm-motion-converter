// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { createPresentationSampler } from './presentation-timing';

/** A 16x16 grid of RGB tile means. Retain no decoded frames or full signatures. */
export interface MotionSample {
  time: number;
  rgb: Uint8Array;
}

// Mean error protects whole-frame motion. The strongest RGB tile preserves
// changes confined to a pointer or a small moving subject.
function distance(a: MotionSample, b: MotionSample): number {
  let sum = 0;
  let peak = 0;
  for (let i = 0; i < a.rgb.length; i += 3) {
    const difference =
      (Math.abs(a.rgb[i]! - b.rgb[i]!) +
        Math.abs(a.rgb[i + 1]! - b.rgb[i + 1]!) +
        Math.abs(a.rgb[i + 2]! - b.rgb[i + 2]!)) /
      3;
    sum += difference;
    peak = Math.max(peak, difference);
  }
  return Math.max((sum * 3) / a.rgb.length, peak / 6);
}

function sameMotion(a: MotionSample, b: MotionSample, c: MotionSample, d: MotionSample) {
  let dot = 0;
  let original = 0;
  let returning = 0;
  for (let i = 0; i < a.rgb.length; i++) {
    const x = b.rgb[i]! - a.rgb[i]!;
    const y = d.rgb[i]! - c.rgb[i]!;
    dot += x * y;
    original += x * x;
    returning += y * y;
  }
  const timeRatio = (d.time - c.time) / (b.time - a.time);
  const expected = original * timeRatio * timeRatio;
  return (
    dot > 0.6 * Math.sqrt(original * returning) &&
    returning >= expected / 4 &&
    returning <= expected * 4
  );
}

export function findReturns(frames: readonly MotionSample[]): number[] {
  if (frames.length < 8) return [];
  const first = frames[0]!;
  // Match a short forward sequence, including the signed change from the
  // starting pose. A single matching still may be travelling in reverse.
  const lead = frames.findIndex((frame) => frame.time - first.time >= 100_000);
  if (lead < 1 || distance(first, frames[lead]!) < 3) return [];
  const groups: { time: number; score: number }[] = [];
  let departed = false;
  let lastMatch = -Infinity;
  for (let i = 1; i + lead < frames.length; i++) {
    const frame = frames[i]!;
    const pose = distance(first, frame);
    if (pose >= 10) departed = true;
    if (!departed || pose > 5 || frame.time - first.time < 250_000) continue;
    const before = distance(frames[i - 1]!, frame);
    if (before > Math.max(12, distance(first, frames[1]!) * 2)) continue;
    let score = pose;
    let valid = true;
    for (let j = 1; j <= lead; j++) {
      const next = frames[i + j]!;
      const reference = frames[j]!;
      const elapsed = reference.time - first.time;
      const delta = distance(reference, next);
      if (
        Math.abs(next.time - frame.time - elapsed) > Math.max(20_000, elapsed / 3) ||
        delta > 6 ||
        distance(next, frames[i + j - 1]!) > 42
      ) {
        valid = false;
        break;
      }
      score += delta;
    }
    if (!valid || !sameMotion(first, frames[lead]!, frame, frames[i + lead]!)) continue;
    const group = groups.at(-1);
    if (!group || i > lastMatch + 1) groups.push({ time: frame.time, score });
    else if (score < group.score) {
      group.score = score;
      group.time = frame.time;
    }
    lastMatch = i;
  }
  return groups.slice(0, 3).map((group) => group.time);
}

/** Compare each omitted source image with the image still on screen. */
export function suggestRate(
  windows: readonly MotionSample[][],
  rates: readonly number[]
): number | null {
  if (!windows.length || windows.some((frames) => frames.length < 4)) return null;
  const series = windows.map((frames) => {
    const changes = frames.filter((frame, i) => i > 0 && distance(frame, frames[i - 1]!) >= 2);
    // Isolated cuts have no neighbouring change. A fast animation can have
    // large changes at every frame or hold each drawing for several frames.
    const motion = new Set(
      changes.filter(
        (frame, i) =>
          frame.time - (changes[i - 1]?.time ?? -Infinity) <= 150_000 ||
          (changes[i + 1]?.time ?? Infinity) - frame.time <= 150_000
      )
    );
    return { frames, motion };
  });
  for (const rate of rates) {
    let changes = 0;
    let missed = 0;
    for (const { frames, motion } of series) {
      let held = frames[0]!;
      const select = createPresentationSampler(rate, 1, 1, rate);
      select(held.time, 0);
      for (let i = 1; i < frames.length; i++) {
        const frame = frames[i]!;

        const sustained = motion.has(frame);
        if (sustained) changes++;
        if (select(frame.time, i)) {
          held = frame;
        } else if (sustained && distance(held, frame) > 5) missed++;
      }
    }
    if (missed <= changes * 0.05) return rate;
  }
  return null;
}
