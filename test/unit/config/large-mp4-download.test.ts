// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { mkdtemp, open, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, it, vi } from 'vite-plus/test';

import { inspectLargeMp4Download } from '../../../validation/windows/large-mp4-trim.ts';

vi.mock('node:fs/promises', async (load) => {
  const original = await load<typeof import('node:fs/promises')>();
  return { ...original, open: vi.fn(original.open) };
});

it('reads the inspected download even if its path is replaced after the size check', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wmc-download-'));
  try {
    const path = join(dir, 'clip.gif');
    const original = Buffer.alloc(120);
    original.write('GIF89a');
    original[original.length - 1] = 0x3b;
    await writeFile(path, original, { flag: 'wx' });
    const handle = await open(path, 'r');
    try {
      const stat = handle.stat.bind(handle);
      vi.spyOn(handle, 'stat').mockImplementationOnce(async () => {
        const info = await stat();
        await rename(path, join(dir, 'retained.gif'));
        await writeFile(path, Buffer.alloc(120), { flag: 'wx' });
        return info;
      });
      vi.mocked(open).mockResolvedValueOnce(handle);
      const decode = vi.fn().mockRejectedValue(new Error('Reached decoder'));
      await expect(
        inspectLargeMp4Download(
          { evaluate: decode } as unknown as Parameters<typeof inspectLargeMp4Download>[0],
          path,
          'gif'
        )
      ).rejects.toThrow('Reached decoder');
      expect(decode).toHaveBeenCalledOnce();
      expect(handle.fd).toBe(-1);
    } finally {
      await handle.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
