// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { describe, expect, it } from 'vite-plus/test';

import { compare, delay, schedule, type Report } from '../../../validation/performance/analysis';
import { workerExecutionCapacity } from '../../../validation/performance/browser';

function fixture(replica: number): Report {
  const sample = {
    ms: 100,
    delayMs: 0,
    capacity: 65536,
    sha256: 'f'.repeat(64),
    frames: 15,
    bytes: 120,
  };
  const pairs = schedule(replica).map((spec) => ({
    ...spec,
    a: { ...sample },
    b: {
      ...sample,
      ms: spec.control === 'delay' ? 100 + delay : spec.control === 'aa' ? 100 : 75,
      delayMs: spec.control === 'delay' ? delay : 0,
    },
  }));
  const cases = ['public', 'synthetic'].flatMap((clip) =>
    ['gif', 'vp8'].flatMap((engine) =>
      ['engine', 'browser'].map((lane) => ({
        id: [clip, engine, lane].join('/'),
        input: '1'.repeat(64),
        rgba: '2'.repeat(64),
        a: 'a'.repeat(64),
        b: 'b'.repeat(64),
        warmup: { a: sample, b: sample },
        pairs: structuredClone(pairs),
      }))
    )
  );
  return {
    head: 'head',
    core: 'core',
    manifest: 'manifest',
    baseline: 'a',
    candidate: 'b',
    run: '123',
    attempt: '1',
    node: 'node',
    chromium: 'chromium',
    platform: 'linux',
    arch: 'x64',
    ffmpeg: 'ffmpeg',
    boot: String(replica),
    replica,
    cases,
  };
}
describe('hosted codec evidence', () => {
  it('requires completed GIF WASM capacity for either retained or pooled execution', () => {
    const requestId = 'request';
    const worker = {
      completes: [{ requestId }],
      retainedRoute: { requestId, gifRetainedWasmCapacityBytes: 65_536 },
      encodingProgress: {
        requestId,
        encodedFrames: 2,
        gifPooledWasmCapacityBytes: 131_072,
      },
    };
    expect(workerExecutionCapacity('gif', worker)).toBe(65_536);
    const pooled = { ...worker, retainedRoute: null };
    expect(workerExecutionCapacity('gif', pooled)).toBe(131_072);
    expect(workerExecutionCapacity('gif', { ...pooled, completes: [] })).toBe(0);
    for (const invalid of [
      { requestId: 'different' },
      { encodedFrames: 0 },
      { gifPooledWasmCapacityBytes: 512 * 1024 * 1024 + 1 },
    ]) {
      expect(
        workerExecutionCapacity('gif', {
          ...pooled,
          encodingProgress: { ...pooled.encodingProgress, ...invalid },
        })
      ).toBe(0);
    }
  });

  it('requires completed owned VP8 frames and steps in addition to WASM capacity', () => {
    const requestId = 'request';
    const worker = {
      completes: [{ requestId }],
      retainedRoute: null,
      encodingProgress: {
        requestId,
        ownedVp8Frames: 2,
        ownedVp8Steps: 4,
        ownedVp8PeakActualLinearCapacityBytes: 196_608,
      },
    };
    expect(workerExecutionCapacity('vp8', worker)).toBe(196_608);
    for (const missing of [{ ownedVp8Frames: 0 }, { ownedVp8Steps: 0 }]) {
      expect(
        workerExecutionCapacity('vp8', {
          ...worker,
          encodingProgress: { ...worker.encodingProgress, ...missing },
        })
      ).toBe(0);
    }
  });

  it('requires independent, complete and byte-matched repetitions', () => {
    const a = fixture(1),
      b = fixture(2);
    expect(compare(a, b).every((r) => r.verdict === 'faster')).toBe(true);
    expect(() => compare(a, { ...b, boot: a.boot })).toThrow(/distinct runners/);
    expect(() => compare(a, { ...b, manifest: 'other' })).toThrow(/Runner mismatch/);
    const row = b.cases[0]!;
    row.pairs[0]!.b.sha256 = 'changed';
    expect(() => compare(a, b)).toThrow(/Output mismatch/);
    row.pairs.shift();
    expect(() => compare(a, b)).toThrow(/Incomplete or reordered/);
  });
  it('checks calibration before reporting identical binaries', () => {
    const a = fixture(1),
      b = fixture(2);
    for (const r of [a, b]) r.cases[0]!.b = r.cases[0]!.a;
    expect(compare(a, b)[0]?.verdict).toBe('identical engines');
    for (const p of b.cases[0]!.pairs) if (p.control === 'aa') p.b.ms = 150;
    expect(compare(a, b)[0]?.verdict).toBe('uncalibrated');
  });

  it('does not credit noise, a timer missing the delay, or opposite results', () => {
    const a = fixture(1),
      b = fixture(2);
    for (const p of b.cases[0]!.pairs) if (p.control === 'aa') p.b.ms = 140;
    for (const p of b.cases[1]!.pairs) if (p.control === 'delay') p.b.ms = 600;
    for (const p of b.cases[2]!.pairs) if (p.control === 'ab') p.b.ms = 120;
    expect(
      compare(a, b)
        .slice(0, 3)
        .map((r) => r.verdict)
    ).toEqual(['uncalibrated', 'uncalibrated', 'not reproduced']);
    b.cases[0]!.pairs.find((p) => p.control === 'delay')!.b.delayMs = 0;
    expect(() => compare(a, b)).toThrow(/delay/);
  });

  it.each([
    [7 - 1e-9, 7 + 1e-9, 'inconclusive'],
    [7 - 1e-9, -7 - 1e-9, 'inconclusive'],
    [7, 7.000001, 'faster'],
    [7, -7.000001, 'slower'],
    [0, 5 + 1e-9, 'inconclusive'],
    [0, 5.000001, 'faster'],
    [15 + 1e-9, 20, 'faster'],
    [15.000001, 20, 'uncalibrated'],
  ] as const)(
    'compares a %s ms noise floor with a %s ms gain at nanosecond precision',
    (noise, gain, verdict) => {
      const left = fixture(1);
      const right = fixture(2);
      for (const report of [left, right]) {
        for (const pair of report.cases[0]!.pairs) {
          if (pair.control === 'aa' || pair.control === 'ab') {
            pair.a.ms = 100;
            pair.b.ms = 100 - (pair.control === 'aa' ? noise : gain);
          }
        }
      }
      expect(compare(left, right)[0]?.verdict).toBe(verdict);
    }
  );

  it('rejects elapsed times outside the safe nanosecond range', () => {
    for (const time of [Number.MIN_VALUE, Number.MAX_SAFE_INTEGER]) {
      const report = fixture(1);
      report.cases[0]!.pairs[0]!.a.ms = time;
      expect(() => compare(report, fixture(2))).toThrow(/elapsed time/);
    }
  });

  it('uses the full paired deviation before comparing the gain to measured noise', () => {
    const left = fixture(1);
    const right = fixture(2);
    const controls = [0.6, 4.2, -2.6, 3.3, 3.7, -3.7, -4.4];
    const gains = [17.9, 7.9, 8.8, 8, 10.4, 9.5, 5.3];
    for (const report of [left, right]) {
      for (const { control, a, b, block } of report.cases[0]!.pairs) {
        if (control === 'aa' || control === 'ab') {
          const delta = (control === 'aa' ? controls : gains)[block]!;
          b.ms = a.ms - delta;
        }
      }
    }
    const row = compare(left, right)[0]!;
    expect(row.verdict).toBe('inconclusive');
    for (const metrics of row.measurements) {
      expect(metrics.noise).toBe(7);
      expect(metrics.ab).toMatchObject({ gain: 8.8, mad: 0.9, lower: 7 });
    }
  });

  it('checks the delay tolerance at the same precision as elapsed time', () => {
    const left = fixture(1);
    const right = fixture(2);
    for (const { control, a, b } of right.cases[0]!.pairs) {
      if (control === 'delay') {
        b.ms = a.ms + 375 + 1e-9;
      }
    }
    expect(compare(left, right)[0]!.measurements[1]!.sensitive).toBe(true);
    for (const { control, b } of right.cases[0]!.pairs) {
      if (control === 'delay') {
        b.ms += 0.000001;
      }
    }
    expect(compare(left, right)[0]!.verdict).toBe('uncalibrated');
  });
});
