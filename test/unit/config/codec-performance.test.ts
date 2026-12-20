// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { describe, expect, it } from 'vite-plus/test';

import { compare, delay, schedule, type Report } from '../../../validation/performance/analysis';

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
});
