// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, open, rm, statfs, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { type LargeTrimRange, readBoundedFile } from './large-mp4-trim.ts';

const INPUT_DIRECTORY = 'validation/windows/inputs';
const GENERATED_DIRECTORY = 'dist-validation';

const MIB = 1024 ** 2;
const MAX_HEADER_BYTES = MIB;
const MAX_POOL_BYTES = 48 * MIB;
const MAX_PARTS = 30_000;
const FOUR_GIB = 4 * 1024 ** 3;

const SPECIMENS = [
  {
    name: 'webm',
    extension: 'webm',
    duration: 504,
    recipeBytes: 35_600_264,
    recipeSha256: '60cfdba4f4a92d975731bf2fd81f88a6734b11dbf670b5f04865ef5118c58662',
  },
  {
    name: 'mkv',
    extension: 'mkv',
    duration: 408,
    recipeBytes: 43_903_244,
    recipeSha256: '8c88d8ddd4dc864c110d072ce4910b09dccabf8d8e63af948e708b5129c1d2b9',
  },
  {
    name: 'fmp4',
    extension: 'mp4',
    duration: 408,
    recipeBytes: 43_908_739,
    recipeSha256: '8bfc862a2d3bccf55089bda60090dc9e52ae8bbca7540c32b65bd6d7f8126a62',
  },
] as const;
type Specimen = (typeof SPECIMENS)[number];

function recipeName(name: Specimen['name']) {
  return `large-container-${name}.bin`;
}

export const LARGE_CONTAINER_RECIPES = SPECIMENS.map((specimen) => ({
  ...specimen,
  path: `${GENERATED_DIRECTORY}/${recipeName(specimen.name)}`,
}));

type Recipe = {
  bytes: number;
  sha256: string;
  parts: [offset: number, length: number][];
  pool: Buffer;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

async function loadVerifiedBytes(path: string, specimen: Specimen) {
  assert(
    specimen.recipeBytes >= 4 && specimen.recipeBytes <= 4 + MAX_HEADER_BYTES + MAX_POOL_BYTES
  );
  const recipe = await readBoundedFile(path, specimen.recipeBytes, specimen.recipeBytes);
  assert.equal(
    createHash('sha256').update(recipe).digest('hex'),
    specimen.recipeSha256,
    `${specimen.name} recipe hash mismatch`
  );
  return recipe;
}

function parseRecipe(recipe: Buffer, specimen: Specimen): Recipe {
  const headerBytes = recipe.readUInt32LE();
  assert(headerBytes > 0 && headerBytes <= MAX_HEADER_BYTES && 4 + headerBytes < recipe.length);
  const pool = recipe.subarray(4 + headerBytes);
  assert(pool.length <= MAX_POOL_BYTES);
  const header: unknown = JSON.parse(recipe.toString('utf8', 4, 4 + headerBytes));
  assert(isRecord(header));
  const { name, duration, bytes, sha256, parts } = header;
  assert.equal(name, specimen.name);
  assert.equal(duration, specimen.duration);
  assert(isInteger(bytes) && bytes > FOUR_GIB && bytes <= 16 * 1024 ** 3);
  assert(typeof sha256 === 'string' && /^[a-f0-9]{64}$/.test(sha256));
  assert(Array.isArray(parts) && parts.length > 0 && parts.length <= MAX_PARTS);

  let remaining = bytes;
  const ranges: Recipe['parts'] = [];
  for (const part of parts as unknown[]) {
    assert(Array.isArray(part) && part.length === 2);
    const [offset, length]: unknown[] = part;
    assert(isInteger(offset) && offset >= 0);
    assert(isInteger(length) && length > 0 && length <= pool.length - offset);
    remaining -= length;
    assert(remaining >= 0);
    ranges.push([offset, length]);
  }
  assert.equal(remaining, 0);
  return { bytes, sha256, parts: ranges, pool };
}

async function reconstruct(path: string, { bytes, sha256, parts, pool }: Recipe) {
  const file = await open(path, 'wx+');
  try {
    for (const [offset, length] of parts)
      await file.writeFile(pool.subarray(offset, offset + length));
    assert.equal((await file.stat()).size, bytes);
    const hash = createHash('sha256');
    for await (const chunk of file.createReadStream({
      start: 0,
      end: bytes - 1,
      autoClose: false,
    })) {
      hash.update(chunk);
    }
    assert.equal(hash.digest('hex'), sha256, 'Reconstructed container hash mismatch');
  } finally {
    await file.close();
  }
}

export async function withLargeContainer<T>(
  recipePath: string,
  specimen: Specimen,
  bundleRoot: string,
  exercise: (fixture: string) => Promise<T>
) {
  const directory = await mkdtemp(join(bundleRoot, `wmc-large-${specimen.name}-`));
  try {
    const fixture = join(directory, `over-4gib-${specimen.name}.${specimen.extension}`);
    const verified = await (async () => {
      const recipe = parseRecipe(await loadVerifiedBytes(recipePath, specimen), specimen);
      const capacity = await statfs(directory, { bigint: true });
      assert(capacity.bavail * capacity.bsize >= BigInt(recipe.bytes), 'Insufficient guest space');
      await reconstruct(fixture, recipe);
      return { name: specimen.name, bytes: recipe.bytes, sha256: recipe.sha256 };
    })();
    return { fixture: verified, observations: await exercise(fixture) };
  } finally {
    await rm(directory, { recursive: true, maxRetries: 3, retryDelay: 100 });
  }
}

export function largeContainerRanges(duration: Specimen['duration']): LargeTrimRange[] {
  const middle = 4 * Math.floor(duration / 8);
  const format = (seconds: number) =>
    `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}.0`;
  const starts = [
    ['start', 0],
    ['middle', middle],
    ['end', duration - 2],
  ] as const;
  return starts.map(([id, start]) => ({
    id,
    start,
    end: start + 2,
    startDisplay: format(start),
    endDisplay: format(start + 2),
  }));
}

if (import.meta.main) {
  await mkdir(GENERATED_DIRECTORY, { recursive: true });
  for (const specimen of LARGE_CONTAINER_RECIPES) {
    const recipe = await loadVerifiedBytes(
      join(INPUT_DIRECTORY, recipeName(specimen.name)),
      specimen
    );
    parseRecipe(recipe, specimen);
    try {
      await writeFile(specimen.path, recipe, { flag: 'wx' });
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
      await loadVerifiedBytes(specimen.path, specimen);
    }
  }
}
