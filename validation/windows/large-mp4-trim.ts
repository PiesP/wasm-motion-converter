// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, rm, stat, statfs, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { Page } from '@playwright/test';

import { inspectAnimatedOutput } from './output-contract.ts';

export const LARGE_MP4_RECIPE = 'dist-validation/large-mp4-trim.bin';
const INPUT_RECIPE = 'validation/windows/inputs/large-mp4-trim.bin';
const RECIPE_BYTES = 43_467_307;
const RECIPE_DIGEST = 'c9845e470bd6dd388fbe000ce50e9e193c469b29a5c7de99243ac5c5a795d072';
const HEADER_BYTES = 48;
const PERIOD_BYTES = 43_313_641;
const PERIODS = 100;
const VIDEO_BYTES = RECIPE_BYTES + (PERIODS - 1) * PERIOD_BYTES;
const VIDEO_DIGEST = 'b21eac80679ac758eef477702cc9de3d6eb505bf7530dde1793194046a9ba138';

function digest(bytes: Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function loadRecipe(path: string) {
  const input = await open(path, 'r');
  try {
    const info = await input.stat();
    assert(info.isFile() && info.size === RECIPE_BYTES, 'MP4 recipe size mismatch');
    const recipe = await input.readFile();
    assert.equal(digest(recipe), RECIPE_DIGEST, 'MP4 recipe hash mismatch');
    return recipe;
  } finally {
    await input.close();
  }
}

async function reconstruct(path: string, recipe: Buffer) {
  const file = await open(path, 'wx');
  try {
    const periodEnd = HEADER_BYTES + PERIOD_BYTES;
    const period = recipe.subarray(HEADER_BYTES, periodEnd);
    await file.writeFile(recipe.subarray(0, HEADER_BYTES));
    for (let index = 0; index < PERIODS; index++) await file.writeFile(period);
    await file.writeFile(recipe.subarray(periodEnd));
  } finally {
    await file.close();
  }
  assert.equal((await stat(path)).size, VIDEO_BYTES);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  assert.equal(hash.digest('hex'), VIDEO_DIGEST, 'Reconstructed MP4 hash mismatch');
}

export async function withLargeMp4<T>(
  recipePath: string,
  bundleRoot: string,
  exercise: (fixture: string) => Promise<T>
) {
  const recipe = await loadRecipe(recipePath);
  const capacity = await statfs(bundleRoot, { bigint: true });
  assert(capacity.bavail * capacity.bsize >= BigInt(VIDEO_BYTES), 'Insufficient guest MP4 space');
  const directory = await mkdtemp(join(bundleRoot, 'wmc-large-mp4-'));
  try {
    const fixture = join(directory, 'indexed-over-4gib.mp4');
    await reconstruct(fixture, recipe);
    const observations = await exercise(fixture);
    return { fixture: { bytes: VIDEO_BYTES, sha256: VIDEO_DIGEST }, observations };
  } finally {
    await rm(directory, { recursive: true, maxRetries: 3, retryDelay: 100 });
  }
}

export const LARGE_MP4_RANGES = [
  { id: 'start', start: 0, end: 2, startDisplay: '0:00.0', endDisplay: '0:02.0' },
  { id: 'middle', start: 200, end: 202, startDisplay: '3:20.0', endDisplay: '3:22.0' },
  { id: 'end', start: 398, end: 400, startDisplay: '6:38.0', endDisplay: '6:40.0' },
] as const;

export async function selectLargeMp4Range(page: Page, range: (typeof LARGE_MP4_RANGES)[number]) {
  const start = page.locator('#trim-start-input');
  const end = page.locator('#trim-end-input');
  // Reset start first when returning from the previous format's end case.
  if (range.start === 0) {
    await start.fill('0');
    await start.press('Tab');
  }
  await end.fill(String(range.end));
  await end.press('Tab');
  await start.fill(String(range.start));
  await start.press('Tab');
  assert.equal(await start.inputValue(), range.startDisplay);
  assert.equal(await end.inputValue(), range.endDisplay);
}

export async function inspectLargeMp4Download(page: Page, path: string, format: 'gif' | 'webp') {
  const { size } = await stat(path);
  assert(size > 100 && size <= 16 * 1024 ** 2, 'Unexpected clip size');
  const bytes = await readFile(path);
  assert.equal(bytes.byteLength, size);
  if (format === 'gif') {
    assert(['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6)));
    assert.equal(bytes.at(-1), 0x3b);
  } else {
    assert.equal(bytes.toString('ascii', 0, 4), 'RIFF');
    assert.equal(bytes.toString('ascii', 8, 12), 'WEBP');
    assert.equal(bytes.readUInt32LE(4) + 8, bytes.byteLength);
  }
  const decoded = await inspectAnimatedOutput(page, bytes, format, {});
  assert.equal(decoded.repetitionCount, Infinity);
  assert(decoded.frameCount > 1 && decoded.frameCount <= 48);
  const durationsMs = decoded.frames.map((frame) => {
    assert(frame.complete && frame.durationMs > 0);
    assert.equal(frame.width, 640);
    assert.equal(frame.height, 360);
    return frame.durationMs;
  });
  assert.equal(
    durationsMs.reduce((total, value) => total + value, 0),
    2_000
  );
  return {
    bytes: bytes.byteLength,
    sha256: digest(bytes),
    frames: decoded.frameCount,
    durationsMs,
  };
}

if (import.meta.main) {
  const recipe = await loadRecipe(INPUT_RECIPE);
  await mkdir(dirname(LARGE_MP4_RECIPE), { recursive: true });
  await writeFile(LARGE_MP4_RECIPE, recipe, { flag: 'wx' });
}
