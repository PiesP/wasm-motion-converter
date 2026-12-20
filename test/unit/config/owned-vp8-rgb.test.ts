import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, expect, it } from 'vite-plus/test';

import { rgbEvidence, restoreRgb } from '../../../scripts/test/owned-vp8-rgb';

const roots: string[] = [];
const bytes = new Uint8Array([1, 2, 3]);

function run() {
  const root = mkdtempSync(join(tmpdir(), 'vp8-rgb-'));
  roots.push(root);
  const frames = rgbEvidence(root);
  const first = frames.write('source.rgb', bytes, 1, 1);
  const second = frames.write('decoded.rgb', bytes, 1, 1);
  return { root, frames, first, second };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true });
});

it('restores independently writable files from one verified object', () => {
  const { root, frames, first, second } = run();
  const unrelated = join(root, 'extra.rgb');
  writeFileSync(unrelated, bytes);
  frames.finish(true, true, false);
  expect([first, second].some((p) => existsSync(p))).toBe(false);
  expect(existsSync(unrelated)).toBe(true);
  expect(readdirSync(join(root, 'rgb-objects'))).toHaveLength(1);
  const restored = join(root, 'restored');
  restoreRgb(root, restored);
  expect([...readFileSync(join(restored, 'source.rgb'))]).toEqual([...bytes]);
  writeFileSync(join(restored, 'source.rgb'), 'changed');
  expect([...readFileSync(join(restored, 'decoded.rgb'))]).toEqual([...bytes]);
  expect(() => restoreRgb(root, restored)).toThrow();
});

it.each([
  [false, true, false],
  [true, false, false],
  [true, true, true],
])('keeps raw frames when complete=%s, passed=%s, keep=%s', (complete, passed, keep) => {
  const { frames, first, second } = run();
  frames.finish(complete, passed, keep);
  expect([first, second].every((p) => existsSync(p))).toBe(true);
});

it('keeps all originals on changed inputs and refuses corrupt archives', () => {
  const { frames, first, second } = run();
  writeFileSync(second, 'bad');
  expect(() => frames.finish(true, true, false)).toThrow();
  expect(existsSync(first)).toBe(true);
  expect(readFileSync(second, 'utf8')).toBe('bad');
  const clean = run();
  clean.frames.finish(true, true, false);
  const objects = join(clean.root, 'rgb-objects');
  writeFileSync(join(objects, readdirSync(objects)[0]!), 'broken');
  expect(() => restoreRgb(clean.root, join(clean.root, 'restore'))).toThrow();
});

it('refuses a replaced frame even when it contains identical bytes', () => {
  const { root, frames, first } = run();
  renameSync(first, join(root, 'original'));
  writeFileSync(first, bytes);
  expect(() => frames.finish(true, true, false)).toThrow('RGB file changed');
  expect([...readFileSync(first)]).toEqual([...bytes]);
});
