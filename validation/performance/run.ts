// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { cpus, release, totalmem } from 'node:os';
import { join } from 'node:path';

import { chromium } from '@playwright/test';

import { startStaticServer } from '../windows/profile.ts';
import { analyze, delay, schedule, type Pair, type Sample } from './analysis.ts';
import { convert, digest } from './browser.ts';
import { decode, encoder } from './engine.ts';

const [root, baseline, candidate, replicaId, output] = process.argv.slice(2);
assert(root && baseline && candidate && output);
const replica = Number(replicaId);
assert(replica === 1 || replica === 2);
const git = (...args: string[]) => execFileSync('git', args, { maxBuffer: 1024 * 1024 });
const head = git('rev-parse', 'HEAD').toString().trim();
for (const sha of [baseline, candidate]) {
  assert(/^[0-9a-f]{40}$/.test(sha), 'Expected a full commit SHA');
  git('merge-base', '--is-ancestor', sha, head);
}
const manifest = readFileSync('dist/deployment-state.json');
const state = JSON.parse(manifest.toString());
assert.equal(state.sourceSha, head, 'Application built from a different source');
assert.equal(state.sourceDirty, false, 'Use a clean build');
const cases = [];
const server = await startStaticServer(process.cwd());
try {
  const browser = await chromium.launch();
  try {
    for (const clip of ['public', 'synthetic']) {
      const file = join(root, clip + '.webm');
      const frames = decode(file);
      for (const engine of ['gif', 'vp8'] as const) {
        const path =
          engine === 'gif'
            ? 'src/services/gif-scalar-quantizer.wasm'
            : 'crates/owned-vp8/owned-vp8.wasm';
        const a = git('show', baseline + ':' + path),
          b = git('show', candidate + ':' + path);
        const binaries = { a, b };
        const jobs = { a: encoder(engine, a, frames), b: encoder(engine, b, frames) };
        for (const lane of ['engine', 'browser'] as const) {
          const id = [clip, engine, lane].join('/');
          const measure = (arm: 'a' | 'b', pause: number, diagnose = false): Promise<Sample> =>
            lane === 'engine'
              ? jobs[arm](pause)
              : convert(browser, server.url, file, engine, binaries[arm], pause, diagnose);
          const warmup = { a: await measure('a', 0, true), b: await measure('b', 0, true) };
          assert.equal(warmup.a.sha256, warmup.b.sha256, id + ' warmup output mismatch');
          const pairs: Pair[] = [];
          for (const spec of schedule(replica)) {
            const left = () => measure('a', 0);
            const right = () =>
              measure(spec.control === 'ab' ? 'b' : 'a', spec.control === 'delay' ? delay : 0);
            const [first, second] =
              spec.order === 'ab' ? [await left(), await right()] : [await right(), await left()];
            pairs.push({
              ...spec,
              a: spec.order === 'ab' ? first : second,
              b: spec.order === 'ab' ? second : first,
            });
          }
          const metrics = analyze(pairs, replica, warmup.a);
          console.log(id, metrics);
          cases.push({
            id,
            input: digest(readFileSync(file)),
            rgba: digest(Buffer.concat(frames)),
            a: digest(a),
            b: digest(b),
            warmup,
            pairs,
            metrics,
          });
        }
      }
    }
    const report = {
      head,
      core: state.coreSha,
      manifest: digest(manifest),
      boot: digest(readFileSync('/proc/sys/kernel/random/boot_id')),
      ffmpeg: execFileSync('ffmpeg', ['-version'], { encoding: 'utf8' }).split('\n')[0],
      baseline,
      candidate,
      replica,
      run: process.env.GITHUB_RUN_ID,
      attempt: process.env.GITHUB_RUN_ATTEMPT,
      platform: process.platform,
      arch: process.arch,
      os: release(),
      cpu: cpus()[0]?.model,
      cores: cpus().length,
      ram: totalmem(),
      node: process.version,
      chromium: browser.version(),
      image: process.env.ImageVersion,
      cases,
    };
    writeFileSync(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  } finally {
    await browser.close();
  }
} finally {
  server.server.close();
}
