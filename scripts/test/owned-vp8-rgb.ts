/** Lossless, run-local storage for fixed-pixel comparison intermediates. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  constants,
  fstatSync,
  mkdtempSync,
  renameSync,
  rmdirSync,
  type Stats,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';

type Frame = { name: string; sha256: string; bytes: number; width: number; height: number };
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const objectPath = (root: string, sha: string) => join(root, 'rgb-objects', sha + '.gz');
const exclusive = { flag: 'wx', mode: 0o600, flush: true } as const;

function verify(root: string, frame: Frame) {
  assert.match(frame.name, /^[a-zA-Z0-9_-]+\.rgb$/);
  assert.match(frame.sha256, /^[a-f0-9]{64}$/);
  assert(
    Number.isSafeInteger(frame.bytes) &&
      frame.bytes > 0 &&
      frame.bytes === frame.width * frame.height * 3
  );
  const data = gunzipSync(readFileSync(objectPath(root, frame.sha256)), {
    maxOutputLength: frame.bytes,
  });
  assert.equal(data.length, frame.bytes);
  assert.equal(hash(data), frame.sha256);
  return data;
}

function syncDirectory(path: string) {
  if (process.platform === 'win32') return;
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function rgbEvidence(root: string) {
  const files = new Map<Frame, Stats>();
  function check(frame: Frame, path: string) {
    const before = files.get(frame);
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      assert(
        before &&
          stat.isFile() &&
          stat.nlink === 1 &&
          stat.dev === before.dev &&
          stat.ino === before.ino &&
          stat.size === frame.bytes &&
          stat.mtimeMs === before.mtimeMs,
        'RGB file changed'
      );
      const data = readFileSync(fd);
      assert.equal(hash(data), frame.sha256);
      return data;
    } finally {
      closeSync(fd);
    }
  }
  return {
    write(name: string, data: Uint8Array, width: number, height: number) {
      assert.match(name, /^[a-zA-Z0-9_-]+\.rgb$/);
      const path = join(root, name);
      const fd = openSync(path, 'wx', 0o600);
      try {
        writeFileSync(fd, data);
        files.set({ name, width, height, bytes: data.length, sha256: hash(data) }, fstatSync(fd));
      } finally {
        closeSync(fd);
      }
      return path;
    },
    finish(complete: boolean, passed: boolean, keep: boolean) {
      if (keep || !complete || !passed || files.size === 0) return;
      const objects = join(root, 'rgb-objects');
      mkdirSync(objects, { mode: 0o700 });
      const stored = new Set<string>();
      for (const frame of files.keys()) {
        const data = check(frame, join(root, frame.name));
        if (!stored.has(frame.sha256)) {
          writeFileSync(objectPath(root, frame.sha256), gzipSync(data, { level: 1 }), exclusive);
          stored.add(frame.sha256);
        }
        verify(root, frame);
      }
      const index = { version: 1, format: 'rgb24', frames: [...files.keys()] };
      const manifest = join(root, 'rgb-index.json');
      writeFileSync(manifest, JSON.stringify(index) + '\n', exclusive);
      assert.deepEqual(JSON.parse(readFileSync(manifest, 'utf8')), index);
      syncDirectory(objects);
      syncDirectory(root);
      // Move first so a replacement at the original path cannot be unlinked.
      // Leave a changed entry in the private stage for inspection.
      const stage = mkdtempSync(join(root, '.rgb-retire-'));
      for (const frame of files.keys()) {
        const staged = join(stage, frame.name);
        renameSync(join(root, frame.name), staged);
        check(frame, staged);
        verify(root, frame);
        unlinkSync(staged);
      }
      rmdirSync(stage);
    },
  };
}

export function restoreRgb(root: string, destination: string) {
  const index = JSON.parse(readFileSync(join(root, 'rgb-index.json'), 'utf8')) as {
    version: number;
    format: string;
    frames: Frame[];
  };
  assert(index.version === 1 && index.format === 'rgb24' && index.frames.length > 0);
  mkdirSync(destination, { mode: 0o700 });
  for (const frame of index.frames) {
    const bytes = verify(root, frame);
    writeFileSync(join(destination, frame.name), bytes, exclusive);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , root, destination] = process.argv;
  if (!root || !destination) throw new Error('Use owned-vp8-rgb.ts RUN NEW_DIRECTORY');
  restoreRgb(root, destination);
}
