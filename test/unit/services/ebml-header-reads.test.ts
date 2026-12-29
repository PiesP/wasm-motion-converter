// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { EbmlHeaderReads } from '@services/ebml-header-reads';
import { ownedReadCreditStats } from '@services/owned-demux-source-reads';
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
