// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import assert from 'node:assert/strict';
export const rounds = 7;
export const delay = 300;
export const controls = ['aa', 'ab', 'delay'] as const;
export type Control = (typeof controls)[number];
export type Sample = {
  ms: number;
  delayMs: number;
  capacity: number | null;
  bytes: number;
  frames: number;
  sha256: string;
};
export type Pair = { block: number; control: Control; order: string; a: Sample; b: Sample };

export function median(values: number[]) {
  assert(values.length && values.every(Number.isFinite), 'Invalid sample');
  const sorted = [...values].sort((a, b) => a - b);
  return (
    (sorted[Math.floor((values.length - 1) / 2)]! + sorted[Math.floor(values.length / 2)]!) / 2
  );
}

export function schedule(replica: number) {
  const pairs = [];
  for (let block = 0; block < rounds; block++) {
    for (let i = 0; i < controls.length; i++) {
      const control = controls[(block + i + replica - 1) % controls.length]!;
      const order = (block + replica) % 2 ? 'ab' : 'ba';
      pairs.push({ block, control, order });
    }
  }
  return pairs;
}

const NS_PER_MS = 1_000_000;

// Subtracting browser timestamps can leave a sub-nanosecond residue at a tie.
// Keep enough integer headroom for differences, medians and twice the MAD.
function nanoseconds(ms: number) {
  const ns = Math.round(ms * NS_PER_MS);
  assert(
    Number.isFinite(ms) && ns > 0 && ns <= Number.MAX_SAFE_INTEGER / 8,
    'Invalid elapsed time'
  );
  return ns;
}

export function analyze(pairs: Pair[], replica: number, expected: Sample) {
  assert.deepEqual(
    pairs.map(({ block, control, order }) => ({ block, control, order })),
    schedule(replica),
    'Incomplete or reordered cohort'
  );
  for (const { a, b, control } of pairs) {
    for (const sample of [a, b]) {
      assert(Number.isFinite(sample.ms) && sample.ms > 0, 'Invalid elapsed time');
      assert(
        sample.sha256 === expected.sha256 &&
          sample.frames === expected.frames &&
          sample.bytes === expected.bytes,
        'Output mismatch'
      );
    }
    assert(
      a.delayMs === 0 &&
        (control === 'delay' ? b.delayMs >= delay - 2 && b.delayMs <= b.ms : b.delayMs === 0),
      'Missing or misplaced delay'
    );
  }
  function stats(control: Control) {
    const rows = pairs
      .filter((p) => p.control === control)
      .map(({ a, b }) => ({ a: nanoseconds(a.ms), b: nanoseconds(b.ms) }));
    const a = rows.map((p) => p.a);
    const b = rows.map((p) => p.b);
    const diff = rows.map((p) => p.a - p.b);
    const gain = median(diff),
      mad = median(diff.map((d) => Math.abs(d - gain)));
    return {
      a: median(a),
      b: median(b),
      p95A: p95(a),
      p95B: p95(b),
      gain,
      mad,
      lower: gain - 2 * mad,
      upper: gain + 2 * mad,
    };
  }
  function p95(values: number[]) {
    const value = values.sort((a, b) => a - b)[Math.ceil(0.95 * values.length) - 1];
    assert(value !== undefined);
    return value;
  }
  function report(s: ReturnType<typeof stats>) {
    return {
      a: s.a / NS_PER_MS,
      b: s.b / NS_PER_MS,
      p95A: s.p95A / NS_PER_MS,
      p95B: s.p95B / NS_PER_MS,
      gain: s.gain / NS_PER_MS,
      mad: s.mad / NS_PER_MS,
      lower: s.lower / NS_PER_MS,
      upper: s.upper / NS_PER_MS,
      percent: (100 * s.gain) / s.a,
    };
  }
  const aa = stats('aa'),
    ab = stats('ab'),
    probe = stats('delay');
  const injected = median(
    pairs.filter((p) => p.control === 'delay').map((p) => nanoseconds(p.b.delayMs))
  );
  const noise = Math.abs(aa.gain) + 2 * aa.mad;
  const quiet = noise <= Math.max(15 * NS_PER_MS, (3 * aa.a) / 20);
  const sensitive = -probe.upper > 0 && Math.abs(-probe.gain - injected) <= (delay * NS_PER_MS) / 4;
  const threshold = Math.max(noise, ab.a / 20);
  const verdict =
    !quiet || !sensitive
      ? 'uncalibrated'
      : ab.lower > threshold
        ? 'faster'
        : ab.upper < -threshold
          ? 'slower'
          : 'inconclusive';
  return {
    aa: report(aa),
    ab: report(ab),
    probe: report(probe),
    injected: injected / NS_PER_MS,
    noise: noise / NS_PER_MS,
    quiet,
    sensitive,
    verdict,
  };
}

type Observation = {
  id: string;
  input: string;
  rgba: string;
  a: string;
  b: string;
  warmup: { a: Sample; b: Sample };
  pairs: Pair[];
};
export type Report = {
  head: string;
  core: string;
  manifest: string;
  baseline: string;
  candidate: string;
  boot: string;
  run: string;
  attempt: string;
  replica: number;
  node: string;
  chromium: string;
  platform: string;
  arch: string;
  ffmpeg: string;
  cases: Observation[];
};

export function compare(first: Report, second: Report) {
  assert(
    first.replica === 1 &&
      second.replica === 2 &&
      first.boot &&
      second.boot &&
      first.boot !== second.boot,
    'Expected distinct runners'
  );
  for (const key of [
    'head',
    'core',
    'manifest',
    'baseline',
    'candidate',
    'run',
    'attempt',
    'node',
    'chromium',
    'platform',
    'arch',
    'ffmpeg',
  ] as const) {
    assert(first[key] && first[key] === second[key], 'Runner mismatch: ' + key);
  }
  const expected = ['public', 'synthetic'].flatMap((clip) =>
    ['gif', 'vp8'].flatMap((engine) =>
      ['engine', 'browser'].map((lane) => [clip, engine, lane].join('/'))
    )
  );
  for (const report of [first, second])
    assert.deepEqual(
      report.cases.map((c) => c.id),
      expected,
      'Incomplete cases'
    );
  return first.cases.map((left, i) => {
    const right = second.cases[i]!;
    for (const key of ['input', 'rgba', 'a', 'b'] as const) {
      assert(
        /^[0-9a-f]{64}$/.test(left[key]) && right[key] === left[key],
        'Runner input or WASM mismatch: ' + left.id
      );
    }
    const reference = left.warmup.a;
    assert(/^[0-9a-f]{64}$/.test(reference.sha256) && reference.frames > 1 && reference.bytes > 0);
    const measurements = [left, right].map((row, index) => {
      for (const sample of [row.warmup.a, row.warmup.b]) {
        assert(
          sample.sha256 === reference.sha256 &&
            sample.bytes === reference.bytes &&
            sample.frames === reference.frames &&
            sample.capacity &&
            Number.isSafeInteger(sample.capacity) &&
            sample.capacity > 0,
          'Invalid warmup'
        );
      }
      return analyze(row.pairs, index + 1, reference);
    });
    const [a, b] = measurements as [ReturnType<typeof analyze>, ReturnType<typeof analyze>];
    const verdict =
      !a.sensitive || !b.sensitive || !a.quiet || !b.quiet
        ? 'uncalibrated'
        : left.a === left.b
          ? 'identical engines'
          : a.verdict === b.verdict
            ? a.verdict
            : 'not reproduced';
    return { id: left.id, measurements, verdict };
  });
}
