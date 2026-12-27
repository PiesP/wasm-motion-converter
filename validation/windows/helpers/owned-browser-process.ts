// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { execFile } from 'node:child_process';
import { win32 } from 'node:path';

const TASKKILL_SETTLED = 'taskkill settled';

interface OwnedProcessLaunch {
  pid: number;
  parentPid: number;
  executable: string;
  args: readonly string[];
  userData: string;
}

function commandLine(executable: string, args: readonly string[]): string {
  // These are the literal arguments passed to spawn, which quotes spaces and tabs.
  return [executable, ...args]
    .map((arg) => {
      assert(arg && !/["\r\n\0]/u.test(arg) && !arg.endsWith('\\'), 'Unsupported launch argument');
      return /[ \t]/u.test(arg) ? `"${arg}"` : arg;
    })
    .join(' ');
}

export async function terminateOwnedBrowserTree({
  pid,
  parentPid,
  executable,
  args,
  userData,
}: OwnedProcessLaunch): Promise<void> {
  assert.equal(process.platform, 'win32');
  assert(Number.isSafeInteger(pid) && pid > 0 && pid <= 0xffffffff);
  assert(Number.isSafeInteger(parentPid) && parentPid > 0 && parentPid <= 0xffffffff);
  assert(win32.isAbsolute(executable) && win32.isAbsolute(userData));
  assert.deepEqual(
    args.filter((arg) => /^--user-data-dir(?:=|$)/iu.test(arg)),
    [`--user-data-dir=${userData}`],
    'Expected one command-line argument for the owned profile'
  );
  const root = process.env.SystemRoot;
  assert(root && win32.isAbsolute(root), 'Missing Windows system root');
  const system = win32.join(root, 'System32');
  const expected = Buffer.from(
    JSON.stringify({
      executable,
      commandLine: commandLine(executable, args),
      taskkill: win32.join(system, 'taskkill.exe'),
    })
  ).toString('base64');

  // The browser PID cannot be recycled while this process handle is open.
  const script = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$clock = [Diagnostics.Stopwatch]::StartNew()
$process = $null
$killer = $null
$settled = $true
try {
  $expected = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${expected}')) | ConvertFrom-Json
  $process = [Diagnostics.Process]::GetProcessById(${pid})
  $null = $process.Handle
  if ($process.HasExited) { throw 'Owned process exited before verification' }
  $records = @(Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}' -OperationTimeoutSec 2 -ErrorAction Stop)
  $record = $records[0]
  if ($records.Count -ne 1 -or $record.ProcessId -ne ${pid} -or $record.ParentProcessId -ne ${parentPid} -or
      -not [string]::Equals($record.ExecutablePath, $expected.executable, [StringComparison]::OrdinalIgnoreCase) -or
      -not [string]::Equals($record.CommandLine, $expected.commandLine, [StringComparison]::Ordinal)) {
    throw 'Browser process identity mismatch; refusing taskkill'
  }
  if ($clock.ElapsedMilliseconds -ge 5000 -or $process.HasExited) {
    throw 'Owned process could not be verified in time for taskkill'
  }

  $settled = $false
  # Keep the original process handle so even a fast taskkill has a readable exit code.
  $start = [Diagnostics.ProcessStartInfo]::new($expected.taskkill, '/PID ${pid} /T /F')
  $start.UseShellExecute = $false
  $start.CreateNoWindow = $true
  $killer = [Diagnostics.Process]::Start($start)
  $settled = $killer.WaitForExit(5000)
  if (-not $settled) {
    try { $killer.Kill() }
    finally { $settled = $killer.WaitForExit(1000) }
    throw 'Timed out terminating the owned browser tree'
  }
  if ($killer.ExitCode -ne 0) { throw "taskkill failed for owned browser ($($killer.ExitCode))" }
} finally {
  if ($null -ne $killer) { $killer.Dispose() }
  if ($null -ne $process) { $process.Dispose() }
  if ($settled) { [Console]::WriteLine('${TASKKILL_SETTLED}') }
}
`;
  await new Promise<void>((resolve, reject) => {
    execFile(
      win32.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'utf8', timeout: 15_000, maxBuffer: 32_768, windowsHide: true },
      (error, stdout, stderr) => {
        if (stdout.trim().split(/\r?\n/u).at(-1) !== TASKKILL_SETTLED) {
          reject(new Error('Could not confirm Windows taskkill settled', { cause: error }));
        } else if (error) {
          reject(error);
        } else if (stderr.trim()) {
          reject(new Error(`Windows taskkill wrote to stderr: ${stderr.trim()}`));
        } else {
          resolve();
        }
      }
    );
  });
}
