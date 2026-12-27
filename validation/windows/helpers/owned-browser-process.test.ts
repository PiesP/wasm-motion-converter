// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { terminateOwnedBrowserTree } from './owned-browser-process.ts';

test(
  'Windows taskkill requires the spawned parent, executable, and exact profile argument',
  { skip: process.platform !== 'win32', timeout: 50_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'wmc owned browser '));
    const fixture: { child?: ChildProcess } = {};
    t.after(async () => {
      const { child } = fixture;
      if (child?.pid && child.exitCode === null && child.signalCode === null) {
        const exit = once(child, 'exit', { signal: AbortSignal.timeout(4_000) });
        child.kill();
        await exit.catch((cause) => {
          throw new Error(`Unsettled disposable process; retained ${directory}`, { cause });
        });
      }
      await rm(directory, { recursive: true, force: true, maxRetries: 3 });
    });
    const executable = join(await realpath(directory), 'owned-node.exe');
    await copyFile(process.execPath, executable);
    const userData = join(directory, 'unique profile');
    const args = ['-e', 'setTimeout(() => {}, 60000)', '--', `--user-data-dir=${userData}`];
    const child = spawn(executable, args, { stdio: 'ignore', windowsHide: true });
    fixture.child = child;
    await once(child, 'spawn');
    assert(child.pid);
    const expected = { pid: child.pid, parentPid: process.pid, executable, args, userData };
    const wrongProfile = join(directory, 'another profile');
    for (const wrong of [
      { ...expected, parentPid: child.pid },
      { ...expected, executable: join(directory, 'another-node.exe') },
      {
        ...expected,
        args: [...args.slice(0, -1), `--user-data-dir=${wrongProfile}`],
        userData: wrongProfile,
      },
    ]) {
      await assert.rejects(terminateOwnedBrowserTree(wrong), /Browser process identity mismatch/u);
      assert.equal(child.exitCode, null);
      assert.equal(child.signalCode, null);
    }
    await assert.rejects(
      terminateOwnedBrowserTree({ ...expected, args: [...args, args.at(-1)!] }),
      /Expected one command-line argument/u
    );
    const exit = once(child, 'exit', { signal: AbortSignal.timeout(19_000) });
    await Promise.all([terminateOwnedBrowserTree(expected), exit]);
  }
);
