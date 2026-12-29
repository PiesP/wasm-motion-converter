// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { EbmlHeaderReads } from '@services/ebml-header-reads';
import { ownedReadCreditStats, tryAcquireOwnedReadLease } from '@services/owned-demux-source-reads';
import { expect, it, vi } from 'vite-plus/test';

function header() {
  const bytes = new Uint8Array(128);
  // 512-byte cluster with a SimpleBlock whose next sibling starts at 256.
  bytes.set([0x1f, 0x43, 0xb6, 0x75, 0x41, 0xfa, 0xa3, 0x40, 0xf7, 0x81, 0, 0, 0x80]);
  return bytes.buffer;
}

it('uses exact offsets and lengths only, and releases all speculative credit', async () => {
  const slice = vi.fn((start: number, end: number) => ({
    arrayBuffer: async () =>
      start === 0 ? header() : new Uint8Array(end - start).fill(start / 256).buffer,
  }));
  const reader = new EbmlHeaderReads({ size: 1024, slice }, () => true);
  try {
    await reader.read(0, 128);
    expect(slice.mock.calls).toEqual([
      [0, 128],
      [256, 384],
      [512, 640],
    ]);
    expect(ownedReadCreditStats().liveBytes).toBe(256);
    expect((await reader.read(256, 8)).byteLength).toBe(8);
    expect(new Uint8Array(await reader.read(256, 128))[0]).toBe(1);
    expect(slice).toHaveBeenCalledTimes(4);
  } finally {
    reader.release();
  }
  expect(ownedReadCreditStats().liveBytes).toBe(0);
});

it('retains pending range credit until cancelled underlying reads settle', async () => {
  const late = Promise.withResolvers<ArrayBuffer>();
  const abort = new AbortController();
  const slice = vi.fn((start: number) => ({
    arrayBuffer: () => (start === 0 ? Promise.resolve(header()) : late.promise),
  }));
  const reader = new EbmlHeaderReads({ size: 1024, slice }, () => true, abort.signal);
  try {
    await reader.read(0, 128);
    const next = reader.read(256, 128);
    abort.abort();
    await expect(next).rejects.toMatchObject({ name: 'AbortError' });
    expect(ownedReadCreditStats().retiredBytes).toBe(256);
  } finally {
    reader.release();
    late.resolve(header());
  }
  await vi.waitFor(() => expect(ownedReadCreditStats().liveBytes).toBe(0));
  expect(slice).toHaveBeenCalledTimes(3);
});

it('stops prediction on unknown size and rejects a failed demanded prefix', async () => {
  const unknown = header();
  new Uint8Array(unknown)[4] = 0xff;
  const slice = vi.fn((start: number) => ({
    arrayBuffer: async () => {
      if (start === 0) return unknown;
      if (start === 128) return header();
      throw new Error('fixture read failed');
    },
  }));
  const reader = new EbmlHeaderReads({ size: 1024, slice }, () => true);
  try {
    await reader.read(0, 128);
    expect(slice).toHaveBeenCalledOnce();
    await reader.read(128, 128);
    await expect(reader.read(384, 128)).rejects.toThrow('fixture read failed');
  } finally {
    reader.release();
  }
  expect(ownedReadCreditStats().liveBytes).toBe(0);
});

it('counts each physical prefix once and does not issue reads over the remaining budget', async () => {
  let remaining = 256;
  const charge = vi.fn((size: number) => {
    if (size > remaining) return false;
    remaining -= size;
    return true;
  });
  const slice = vi.fn(() => ({ arrayBuffer: async () => header() }));
  const reader = new EbmlHeaderReads({ size: 1024, slice }, charge);
  try {
    await reader.read(0, 128);
    expect(remaining).toBe(0);
    expect(slice).toHaveBeenCalledTimes(2);
    await reader.read(256, 128);
    await expect(reader.read(512, 128)).rejects.toThrow('metadata read limit');
    expect(slice).toHaveBeenCalledTimes(2);
  } finally {
    reader.release();
  }
  expect(ownedReadCreditStats().liveBytes).toBe(0);
});

it('resumes nearby block predictions as full prefix slots are consumed', async () => {
  const starts = new Set<number>();
  const slice = vi.fn((start: number) => ({
    arrayBuffer: async () => {
      starts.add(start);
      return start % 512 === 0 ? header() : new ArrayBuffer(128);
    },
  }));
  const reader = new EbmlHeaderReads({ size: 51200, slice }, () => true);
  try {
    await reader.read(0, 128);
    await vi.waitFor(() => expect(starts.size).toBe(65));
    expect(ownedReadCreditStats().liveBytes).toBe(64 * 128);
    for (let i = 1; i <= 8; i++) await reader.read(i * 256, 128);
    await vi.waitFor(() => expect(starts.size).toBe(73));
    expect([...starts].sort((a, b) => a - b)).toEqual(
      Array.from({ length: 73 }, (_, i) => i * 256)
    );
    expect(slice).toHaveBeenCalledTimes(73);
  } finally {
    reader.release();
  }
  expect(ownedReadCreditStats().liveBytes).toBe(0);
});

function indexedHead() {
  const head = new Uint8Array(192);
  // Segment data at 12. SeekHead points at Cues at absolute offset 1024.
  head.set([
    0x1a, 0x45, 0xdf, 0xa3, 0x81, 1, 0x18, 0x53, 0x80, 0x67, 0x47, 0xf4, 0x11, 0x4d, 0x9b, 0x74,
    0x8f, 0x4d, 0xbb, 0x8c, 0x53, 0xab, 0x84, 0x1c, 0x53, 0xbb, 0x6b, 0x53, 0xac, 0x82, 3, 0xf4,
  ]);
  return head;
}

function cueTable(offset: number) {
  const cues = new Uint8Array(1024);
  cues.set([
    0x1c,
    0x53,
    0xbb,
    0x6b,
    0x88,
    0xbb,
    0x86,
    0xb7,
    0x84,
    0xf1,
    0x82,
    offset >> 8,
    offset & 255,
  ]);
  return cues.buffer;
}

it('uses a segment-relative cue in a gap without treating the hint as media or following distant clusters', async () => {
  const charge = vi.fn(() => true);
  const slice = vi.fn((at: number) => ({
    arrayBuffer: async () =>
      at === 1024
        ? slice.mock.calls.length === 1
          ? cueTable(500)
          : new ArrayBuffer(128)
        : header(),
  }));
  const reader = new EbmlHeaderReads({ size: 2048, slice }, charge);
  try {
    await reader.prime(indexedHead());
    await vi.waitFor(() => expect(slice).toHaveBeenCalledTimes(2));
    expect(slice.mock.calls.flat()).toEqual([1024, 2048, 512, 640]);
    expect(await reader.read(512, 128)).toEqual(header());
    expect(await reader.read(768, 128)).toEqual(header());
    expect(charge.mock.calls.flat()).toEqual([1024, 128, 128, 128]);
  } finally {
    reader.release();
  }
  expect(ownedReadCreditStats().liveBytes).toBe(0);
});

it('starts prediction from the first cluster already in the head', async () => {
  const head = indexedHead();
  head.set([0xec, 0x8e], 32);
  head.set(new Uint8Array(header()), 48);
  const slice = vi.fn((at: number) => ({
    arrayBuffer: async () => (at === 1024 ? cueTable(36) : new ArrayBuffer(128)),
  }));
  const reader = new EbmlHeaderReads({ size: 2048, slice }, () => true);
  try {
    await reader.prime(head);
    expect(slice.mock.calls.flat()).toEqual([1024, 2048, 304, 432, 560, 688]);
  } finally {
    reader.release();
  }
  await vi.waitFor(() => expect(ownedReadCreditStats().liveBytes).toBe(0));
});

it.each(['overflow', 'truncated', 'failed', 'invalid', 'budget'])(
  'keeps exact reads available after %s Cues',
  async (kind) => {
    const slice = vi.fn((at: number) => ({
      arrayBuffer: async () => {
        if (at !== 1024) return new ArrayBuffer(128);
        if (kind === 'failed') throw new Error('optional read failed');
        if (kind === 'invalid') return new ArrayBuffer(1024);
        if (kind === 'truncated') return new ArrayBuffer(4);
        return cueTable(1024);
      },
    }));
    const reader = new EbmlHeaderReads(
      { size: 2048, slice },
      (n) => kind !== 'budget' || n === 128
    );
    try {
      await reader.prime(indexedHead());
      expect(slice).toHaveBeenCalledTimes(kind === 'budget' ? 0 : 1);
      expect((await reader.read(256, 128)).byteLength).toBe(128);
    } finally {
      reader.release();
    }
    expect(ownedReadCreditStats().liveBytes).toBe(0);
  }
);

it('retires the pending Cues read on abort without starting any hints', async () => {
  const late = Promise.withResolvers<ArrayBuffer>();
  const abort = new AbortController();
  const slice = vi.fn(() => ({ arrayBuffer: () => late.promise }));
  const reader = new EbmlHeaderReads({ size: 2048, slice }, () => true, abort.signal);
  try {
    const work = reader.prime(indexedHead());
    abort.abort();
    await expect(work).rejects.toMatchObject({ name: 'AbortError' });
    expect(ownedReadCreditStats().retiredBytes).toBe(1024);
  } finally {
    reader.release();
    late.resolve(cueTable(500));
  }
  await vi.waitFor(() => expect(ownedReadCreditStats().liveBytes).toBe(0));
  expect(slice).toHaveBeenCalledOnce();
});

it('ignores a cluster signature hidden inside a top-level Void', async () => {
  const head = indexedHead();
  head.set([0xec, 0x40, 0xfd], 32);
  head.set(new Uint8Array(header()), 48);
  const slice = vi.fn(() => ({ arrayBuffer: async () => cueTable(36) }));
  const reader = new EbmlHeaderReads({ size: 2048, slice }, () => true);
  try {
    await reader.prime(head);
    expect(slice).toHaveBeenCalledExactlyOnceWith(1024, 2048);
  } finally {
    reader.release();
  }
  expect(ownedReadCreditStats().liveBytes).toBe(0);
});

it('does not turn a deferred optional cue into an ordinary prediction after credit pressure', async () => {
  let held: ReturnType<typeof tryAcquireOwnedReadLease> = null;
  const slice = vi.fn((at: number) => ({
    arrayBuffer: async () => {
      if (at === 1024) return cueTable(500);
      if (at === 512) return header();
      return new ArrayBuffer(128);
    },
  }));
  // Refuse just the optional anchor. A subsequent demand must not cause
  // the denied hint to start following unverified siblings.
  let charges = 0;
  const reader = new EbmlHeaderReads({ size: 2048, slice }, () => ++charges !== 2);
  try {
    await reader.prime(indexedHead());
    expect(slice).toHaveBeenCalledOnce();
    await reader.read(256, 128);
    await vi.waitFor(() => expect(slice).toHaveBeenCalledTimes(3));
    expect(slice.mock.calls.flat()).toEqual([1024, 2048, 256, 384, 512, 640]);
    await reader.read(800, 128);
    expect(ownedReadCreditStats().liveBytes).toBe(0);
    held = tryAcquireOwnedReadLease(16 * 1024 * 1024);
    expect(held).not.toBeNull();
    const other = new EbmlHeaderReads({ size: 2048, slice }, () => true);
    try {
      await other.prime(indexedHead());
    } finally {
      other.release();
    }
    expect(slice).toHaveBeenCalledTimes(4);
  } finally {
    reader.release();
    held?.release();
  }
  expect(ownedReadCreditStats().liveBytes).toBe(0);
});
