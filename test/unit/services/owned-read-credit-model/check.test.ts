// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, it } from 'vite-plus/test';

import { checkEarlyReturn } from './check';

const violation = 'Invariant CreditConservation is violated';

it('requires the counterexample from the launched TLC process even when the log path is replaced', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'credit-log-'));
  const path = join(dir, 'control.log');
  try {
    await expect(
      checkEarlyReturn(dir, async (fd) => {
        writeFileSync(fd, 'A different invariant failed.\n');
        renameSync(path, join(dir, 'original.log'));
        writeFileSync(path, violation);
        return 12;
      })
    ).rejects.toThrow('expected counterexample');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each([0, 12])(
  'keeps the exact control exit status for the expected diagnostic (%i)',
  async (code) => {
    const dir = mkdtempSync(join(tmpdir(), 'credit-status-'));
    try {
      const result = checkEarlyReturn(dir, async (fd) => {
        writeFileSync(fd, violation + '\n');
        return code;
      });
      if (code === 12) await expect(result).resolves.toBeUndefined();
      else await expect(result).rejects.toThrow('expected counterexample');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
);
