// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { createPresentationSampler } from '@services/presentation-timing';

describe('presentation timestamp sampling', () => {
  it.each([24, 29.97, 30, 59.94, 60, 120])(
    'selects twenty presentation slots in one second of %s fps input',
    (sourceFps) => {
      const shouldSelect = createPresentationSampler(sourceFps, sourceFps / 20);
      const selected: number[] = [];
      for (let frame = 0; frame < Math.round(sourceFps); frame++) {
        const startUs = Math.round((frame * 1_000_000) / sourceFps);
        if (shouldSelect(startUs, frame)) selected.push(frame);
      }
      expect(selected).toHaveLength(20);
      expect(selected[0]).toBe(0);
      expect(Math.round((selected.at(-1)! * 1_000_000) / sourceFps)).toBeGreaterThanOrEqual(
        950_000
      );
    }
  );

  it.each([24, 29.97, 59.94, 60, 120])(
    'honors manual 60 fps against a nominal average of 30 with a %s fps section',
    (instantaneousFps) => {
      const select = createPresentationSampler(30, 1, 1, 60);
      const pts = Array.from({ length: Math.round(instantaneousFps) }, (_, i) =>
        Math.round((i * 1_000_000) / instantaneousFps)
      );
      expect(pts.filter(select)).toEqual(
        instantaneousFps > 60 ? pts.filter((_, i) => i % 2 === 0) : pts
      );
    }
  );

  it.each([24, 30, 60, 120])(
    'keeps manual cadence over truncated %i fps ticks and nonzero starts',
    (fps) => {
      for (const quantize of [Math.floor, Math.round])
        for (const offset of [0, 1, 2]) {
          const select = createPresentationSampler(fps, 1, 1, Math.min(fps, 60));
          const markers = Array.from({ length: fps }, (_, i) => i);
          expect(
            markers.filter((i) => select(quantize(((i + offset) * 1_000_000) / fps), i))
          ).toEqual(fps === 120 ? markers.filter((i) => i % 2 === 0) : markers);
        }
    }
  );

  it.each([24, 30, 59.94, 60, 120])('handles a millisecond clock at %i fps', (fps) => {
    const target = fps === 59.94 ? 60 : Math.min(fps, 60);
    const select = createPresentationSampler(fps, 1, 1, target);
    const frames = Array.from({ length: Math.round(fps) }, (_, i) => i);
    expect(frames.filter((i) => select(Math.round(((i + 1) * 1000) / fps) * 1000, i))).toEqual(
      fps === 120 ? frames.filter((i) => i % 2 === 0) : frames
    );
  });

  it('samples 30 fps into 20 and 18 fps without rounding ratios to two', () => {
    const source = Array.from({ length: 30 }, (_, index) => Math.round((index * 1_000_000) / 30));
    const select20 = createPresentationSampler(30, 30 / 20);
    const select18 = createPresentationSampler(30, 30 / 18);
    const selected20 = source.flatMap((startUs, index) =>
      select20(startUs, index) ? [index] : []
    );
    const selected18 = source.flatMap((startUs, index) =>
      select18(startUs, index) ? [index] : []
    );
    expect(selected20).toHaveLength(20);
    expect(selected18).toHaveLength(18);
    expect(selected20.slice(0, 6)).toEqual([0, 2, 3, 5, 6, 8]);
    expect(selected18.slice(0, 6)).toEqual([0, 2, 4, 5, 7, 9]);
  });

  it('retains the first available frame after each VFR boundary without catch-up bursts', () => {
    const select = createPresentationSampler(30, 30 / 20);
    const startsMs = [0, 20, 40, 120, 130, 210];
    const selected = startsMs.filter((startMs, frame) => select(startMs * 1000, frame));
    expect(selected).toEqual([0, 120, 210]);
  });

  it('does not impose an integer frame gap on a fractional VFR cadence', () => {
    const select = createPresentationSampler(10, 2.5);
    const startsMs = [0, 300, 320, 600];
    const selected = startsMs.filter((startMs, frame) => select(startMs * 1000, frame));
    expect(selected).toEqual([0, 300, 600]);
  });

  it('enforces an explicit integer frame floor with dense presentation timestamps', () => {
    const select = createPresentationSampler(30, 2, 2);
    const startsUs = [0, 70_000, 70_001, 70_002];
    expect(startsUs.flatMap((startUs, frame) => (select(startUs, frame) ? [frame] : []))).toEqual([
      0, 2,
    ]);
  });

  it.each([2, 3, 4])('keeps overdue VFR scenes under automatic integer ratio %i', (ratio) => {
    const select = createPresentationSampler(30 * ratio, ratio);
    expect(
      [0, 1_000_000, 2_000_000].flatMap((pts, frame) => (select(pts, frame) ? [pts] : []))
    ).toEqual([0, 1_000_000, 2_000_000]);
  });

  it('keeps the first post-gap scene without a catch-up burst or a source-frame floor', () => {
    const select = createPresentationSampler(60, 4);
    const pts = [0, 10_000, 20_000, 1_000_000, 1_000_001, 1_000_002, 1_100_000];
    expect(pts.flatMap((startUs, frame) => (select(startUs, frame) ? [startUs] : []))).toEqual([
      0, 1_000_000, 1_100_000,
    ]);
  });

  it('does not create a catch-up burst from duplicate presentation timestamps', () => {
    const select = createPresentationSampler(60, 3);
    const pts = [0, 0, 0, 1_000_000, 1_000_000, 1_000_001, 1_050_000];
    expect(pts.flatMap((startUs, frame) => (select(startUs, frame) ? [frame] : []))).toEqual([
      0, 3, 6,
    ]);
  });
});
