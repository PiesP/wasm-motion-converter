// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { readFileSync } from 'node:fs';

import { OwnedDemuxSession } from '@services/owned-demux-session';
import { beforeAll, describe, expect, it, vi } from 'vite-plus/test';

const MAX_READ = 64 * 1024;
const MAX_WASM = 64 * 1024 * 1024;
const fixtureRoot = new URL('../../fixtures/owned-demux/', import.meta.url);
let module: WebAssembly.Module;

beforeAll(async () => {
  module = await WebAssembly.compile(
    Uint8Array.from(
      readFileSync(new URL('../../../src/services/owned-demux.wasm', import.meta.url))
    )
  );
});

function fixture(name: string): Buffer {
  return Buffer.from(readFileSync(new URL(name + '.base64', fixtureRoot), 'utf8'), 'base64');
}

function corruptedFixture(name: string, change: (bytes: Buffer) => void): Blob {
  const bytes = fixture(name);
  change(bytes);
  return new Blob([Uint8Array.from(bytes)]);
}

async function rejectsWithinBounds(source: Blob, maxReads: number): Promise<void> {
  const session = new OwnedDemuxSession(source, module);
  try {
    await expect(session.analyze()).rejects.toThrow(/Owned demux parser error/);
    const stats = session.transferStats;
    expect(stats.rangeReads).toBeLessThanOrEqual(maxReads);
    expect(stats.sourceReadBytes).toBeLessThanOrEqual(maxReads * MAX_READ);
    expect(stats.inputCopiedToWasmBytes).toBeLessThanOrEqual(maxReads * MAX_READ);
    expect(stats.stepCalls).toBeLessThanOrEqual(128);
    expect(stats.wasmCapacityBytes).toBeLessThanOrEqual(MAX_WASM);
  } finally {
    session.release();
  }
}

describe('compiled demux malformed input bounds', () => {
  it('rejects short and overflowing MP4 top-level lengths', async () => {
    await rejectsWithinBounds(new Blob([Uint8Array.of(0, 0, 0, 7, 109, 111, 111, 118)]), 2);
    const extended = Uint8Array.of(0, 0, 0, 1, 109, 100, 97, 116, ...Array(8).fill(255));
    await rejectsWithinBounds(new Blob([extended]), 2);
  });

  it('rejects an MP4 sample-count claim without allocating the claimed index', async () => {
    const source = corruptedFixture('avc-baseline.mp4', (bytes) => {
      const marker = bytes.indexOf('stsz');
      expect(marker).toBeGreaterThan(0);
      bytes.writeUInt32BE(0xffff_ffff, marker + 12);
    });
    await rejectsWithinBounds(source, 8);
  });

  it('bounds MP4 child-box count within one small moov', async () => {
    const child = Buffer.from([0, 0, 0, 8, 102, 114, 101, 101]);
    const body = Buffer.concat(Array.from({ length: 4098 }, () => child));
    const moov = Buffer.alloc(8 + body.length);
    moov.writeUInt32BE(moov.length);
    moov.write('moov', 4, 'ascii');
    body.copy(moov, 8);
    await rejectsWithinBounds(new Blob([Uint8Array.from(moov)]), 4);
  });

  it('rejects invalid EBML VINT and nested Tracks length', async () => {
    await rejectsWithinBounds(
      corruptedFixture('vp8.webm', (bytes) => {
        bytes[4] = 0;
      }),
      4
    );
    await rejectsWithinBounds(
      corruptedFixture('vp8.webm', (bytes) => {
        const marker = bytes.indexOf(Buffer.from([0x16, 0x54, 0xae, 0x6b]), 100);
        expect(marker).toBeGreaterThan(0);
        bytes[marker + 4] = 0x81;
      }),
      8
    );
  });

  it('rejects an oversized TS PAT section and a truncated program', async () => {
    await rejectsWithinBounds(
      corruptedFixture('avc.ts', (bytes) => {
        let changed = 0;
        for (let start = 0; start + 188 <= bytes.length; start += 188) {
          const pid = ((bytes[start + 1]! & 31) << 8) | bytes[start + 2]!;
          if (pid !== 0 || !(bytes[start + 1]! & 0x40)) continue;
          let payload = start + 4;
          if (bytes[start + 3]! & 0x20) payload += 1 + bytes[payload]!;
          const table = payload + 1 + bytes[payload]!;
          expect(table + 3).toBeLessThanOrEqual(start + 188);
          bytes[table + 1] = bytes[table + 1]! | 15;
          bytes[table + 2] = 255;
          changed++;
        }
        expect(changed).toBeGreaterThan(0);
      }),
      4
    );
    await rejectsWithinBounds(new Blob([Uint8Array.from(fixture('avc.ts').subarray(0, 188))]), 2);
  });

  it('skips a sparse mdat without reading its body before rejecting the trailing moov', async () => {
    const size = 64 * 1024 * 1024;
    const source = new Blob([new Uint8Array(8)]);
    const ranges: Array<[number, number]> = [];
    Object.defineProperty(source, 'size', { value: size });
    Object.defineProperty(source, 'slice', {
      value: (start: number, end: number) => {
        ranges.push([start, end]);
        const bytes = new Uint8Array(end - start);
        const header = (offset: number, kind: string, length: number) => {
          const record = new Uint8Array(8);
          new DataView(record.buffer).setUint32(0, length);
          record.set(Buffer.from(kind, 'ascii'), 4);
          const overlapStart = Math.max(start, offset);
          const overlapEnd = Math.min(end, offset + record.length);
          if (overlapStart < overlapEnd)
            bytes.set(
              record.subarray(overlapStart - offset, overlapEnd - offset),
              overlapStart - start
            );
        };
        header(0, 'mdat', size - 8);
        header(size - 8, 'moov', 8);
        return new Blob([bytes]);
      },
    });
    await rejectsWithinBounds(source, 4);
    expect(ranges.some(([start]) => start === size - 8)).toBe(true);
    expect(ranges.every(([start, end]) => end - start <= MAX_READ)).toBe(true);
  });

  it('recovers after format-specific failures using fresh sessions of the same module', async () => {
    for (const [bad, good, codec] of [
      [new Blob([Uint8Array.of(0, 0, 0, 7, 109, 111, 111, 118)]), 'avc-baseline.mp4', 'avc1'],
      [
        corruptedFixture('vp8.webm', (bytes) => {
          bytes[4] = 0;
        }),
        'vp8.webm',
        'VP80',
      ],
      [new Blob([Uint8Array.from(fixture('avc.ts').subarray(0, 188))]), 'avc.ts', 'avc1'],
    ] as const) {
      await rejectsWithinBounds(bad, 2);
      const recovered = new OwnedDemuxSession(new Blob([Uint8Array.from(fixture(good))]), module);
      try {
        const track = await recovered.analyze();
        expect(track.codec).toBe(codec);
        expect(track.packetCount).toBeGreaterThan(0);
        expect(recovered.transferStats.wasmCapacityBytes).toBeLessThanOrEqual(MAX_WASM);
      } finally {
        recovered.release();
      }
    }
  });
});

// Reuse the AVC description and sync table with a synthetic IDR marker.
// A single compact chunk swaps the first two timestamps with signed CTTS.
function indexedAvc(variable = false, count = 200_000): Blob {
  const bytes = fixture('avc-baseline.mp4');
  const data = bytes.indexOf('mdat') + 4;
  const moov = bytes.subarray(bytes.indexOf('moov') - 4);
  const sizes = moov.indexOf('stsz') - 4;
  const box = (type: string, ...words: number[]) => {
    const result = Buffer.alloc(8 + 4 * words.length);
    result.writeUInt32BE(result.length);
    result.write(type, 4);
    words.forEach((word, i) => result.writeInt32BE(word, 8 + 4 * i));
    return result;
  };
  const sizeBox = box('stsz', 0, variable ? 0 : 5, count);
  const entries = Buffer.alloc(variable ? count * 4 : 0);
  for (let offset = 0; offset < entries.length; offset += 4) entries.writeUInt32BE(5, offset);
  sizeBox.writeUInt32BE(sizeBox.length + entries.length, 0);
  const tables = Buffer.concat([
    box('ctts', 1 << 24, 3, 1, 1, 1, -1, count - 2, 0),
    sizeBox,
    entries,
  ]);
  const end = sizes + moov.readUInt32BE(sizes);
  for (const type of ['moov', 'trak', 'mdia', 'minf', 'stbl']) {
    const at = moov.indexOf(type) - 4;
    moov.writeUInt32BE(moov.readUInt32BE(at) + tables.length - (end - sizes), at);
  }
  moov.writeUInt32BE(count, moov.indexOf('stts') + 12);
  moov.writeUInt32BE(1, moov.indexOf('stts') + 16);
  moov.writeUInt32BE(count, moov.indexOf('stsc') + 16);
  bytes.writeUInt32BE(8 + count * 5, data - 8);
  const payload = new Uint8Array(count * 5);
  payload.set([0, 0, 0, 1, 0x65]);
  return new Blob([
    Uint8Array.from(bytes.subarray(0, data)),
    payload,
    Uint8Array.from(Buffer.concat([moov.subarray(0, sizes), tables, moov.subarray(end)])),
  ]);
}

it('allows a signed CTTS lookup inside a compact seek and releases both leases', async () => {
  const session = new OwnedDemuxSession(indexedAvc(), module);
  try {
    const track = await session.analyze();
    expect(track.packetCount).toBe(200_000);
    expect(() => session.packet(1)).toThrow('asynchronous query');
    expect((await session.packetAsync(1)).ptsTicks).toBe(0n);
    await expect(session.findVerifiedKey(2 / track.timescale)).resolves.toBe(0);
    await expect(session.exportIndex()).resolves.toBeNull();
    expect((await session.packetAsync(0)).ptsTicks).toBe(1n);
  } finally {
    session.release();
  }
});

it('admits dense variable samples through expansion and bounds work before the first packet', async () => {
  const large = new OwnedDemuxSession(indexedAvc(true, 264_192), module);
  const excess = new OwnedDemuxSession(indexedAvc(true, 300_000), module);
  try {
    const track = await large.analyze();
    expect(track.packetCount).toBe(264_192);
    expect(large.transferStats.indexMode).toBe('expanded');
    expect(large.transferStats.wasmCapacityBytes).toBeLessThanOrEqual(MAX_WASM);
    expect(large.packet(1).ptsTicks).toBe(0n);
    expect(large.packet(264_191).offset).toBe(48n + 264_191n * 5n);
    await expect(large.findVerifiedKey(2 / track.timescale)).resolves.toBe(0);
    await expect(large.exportIndex()).resolves.toBeNull();
    await expect(excess.analyze()).rejects.toThrow('parser error 3');
  } finally {
    large.release();
    excess.release();
  }
});

it('yields and honors Stop while building a dense variable index', async () => {
  const session = new OwnedDemuxSession(indexedAvc(true, 264_192), module);
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 0);
  try {
    await expect(session.analyze(abort.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(session.transferStats.stepCalls).toBeLessThan(264_192 / 64);
  } finally {
    clearTimeout(timer);
    session.release();
  }
});

it('continues yielding during dense index construction even with a coarse clock', async () => {
  const session = new OwnedDemuxSession(indexedAvc(true, 264_192), module);
  const controller = new AbortController();
  const calls: number[] = [];
  const timer = vi.spyOn(performance, 'now').mockReturnValue(1);
  try {
    vi.stubGlobal('scheduler', {
      yield: async () => {
        calls.push(session.transferStats.stepCalls);
        if (calls.length === 3) controller.abort();
      },
    });
    await expect(session.analyze(controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(calls).toHaveLength(3);
    expect(calls[2]! - calls[1]!).toBe(32);
    expect(session.transferStats.stepCalls).toBe(calls[2]);
  } finally {
    timer.mockRestore();
    vi.unstubAllGlobals();
    session.release();
  }
});
