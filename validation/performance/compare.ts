// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { compare, type Report } from './analysis.ts';

const directory = process.argv[2];
assert(directory);
const read = (replica: number): Report => {
  const report = JSON.parse(
    readFileSync(join(directory, 'replica-' + replica + '.json'), 'utf8')
  ) as Report;
  assert.equal(report.head, process.env.GITHUB_SHA);
  assert.equal(report.run, process.env.GITHUB_RUN_ID);
  assert.equal(report.attempt, process.env.GITHUB_RUN_ATTEMPT);
  return report;
};
const first = read(1);
const results = compare(first, read(2));
console.log('## Paired codec measurements');
for (const sha of [first.baseline, first.candidate]) assert(/^[0-9a-f]{40}$/.test(sha));
console.log('A `' + first.baseline + '` → B `' + first.candidate + '`\n');
console.log(
  'Positive A/B values favor B. All intervals are in milliseconds. Sensitivity uses a 300 ms delay.\n'
);
console.log(
  '| Clip / codec / scope | Runner | A | B | Paired gain | A/A gain ± 2 MAD | Delay observed | Controls | Both runners |'
);
console.log('|---|---|---:|---:|---:|---:|---:|---|---|');
for (const { id, measurements, verdict } of results) {
  for (const [index, { aa, ab, probe, quiet, sensitive }] of measurements.entries()) {
    console.log(
      [
        '',
        id,
        index + 1,
        ab.a.toFixed(2),
        ab.b.toFixed(2),
        ab.percent.toFixed(1) + '%',
        aa.gain.toFixed(2) + ' ± ' + (2 * aa.mad).toFixed(2),
        (-probe.gain).toFixed(2),
        [quiet ? 'A/A OK' : 'noisy', sensitive ? 'delay OK' : 'delay missed'].join(', '),
        verdict,
        '',
      ].join('|')
    );
  }
}
console.log(
  '\nRelative results only. Uncalibrated or inconclusive rows do not establish a speed change. Raw paired samples and warmup WASM capacities are in the two observation artifacts.'
);
