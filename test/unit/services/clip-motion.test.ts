// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { findReturns, suggestRate, type MotionSample } from '@services/clip-motion';
import { describe, expect, it } from 'vite-plus/test';

function samples(n: number, value: (i: number) => number, fps = 60): MotionSample[] {
  return Array.from({ length: n }, (_, i) => ({
    time: Math.round((i * 1_000_000) / fps),
    rgb: new Uint8Array(3).fill(value(i)),
  }));
}

describe('clip analysis', () => {
  it('keeps the shortest complete returns and excludes a reverse crossing and an incomplete tail', () => {
    const wave = samples(810, (i) => 128 + 100 * Math.sin((i * 2 * Math.PI) / 256));
    expect(findReturns(wave)).toEqual([256, 512, 768].map((i) => wave[i]!.time));
    expect(findReturns(wave.slice(0, 256))).toEqual([]);
  });
  it('rejects a slow reverse crossing even with similar adjacent poses', () => {
    const values = [100, 103, 115, 105, 100, 97, 90, 85];
    expect(findReturns(samples(values.length, (i) => values[i]!, 10))).toEqual([]);
  });
  it('rejects static holds, compression noise, cuts and a non-returning movement', () => {
    for (const value of [
      () => 40,
      (i: number) => 40 + (i % 3),
      (i: number) => i,
      (i: number) => (i % 40 < 20 ? 0 : 220),
    ]) {
      expect(findReturns(samples(180, value))).toEqual([]);
    }
  });
  it('checks motion omitted by each grid and ignores a single cut', () => {
    const rates = [12, 15, 18, 24, 30, 60];
    expect(suggestRate([samples(90, (i) => (i % 2) * 80)], rates)).toBe(60);
    expect(suggestRate([samples(90, (i) => (Math.floor(i / 2) % 8) * 20)], rates)).toBe(30);
    expect(suggestRate([samples(90, (i) => i % 3)], rates)).toBe(12);
    expect(suggestRate([samples(90, (i) => (i < 35 ? 0 : 200))], rates)).toBe(12);
    expect(suggestRate([samples(90, (i) => (i % 2) * 10)], rates)).toBe(60);
    expect(suggestRate([samples(90, (i) => (i % 2) * 10, 30)], rates)).toBe(30);
    expect(suggestRate([samples(90, (i) => (i % 2) * 10, 120)], rates)).toBeNull();
    expect(suggestRate([samples(3, () => 0)], rates)).toBeNull();
  });
});
