// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  createReadStream,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tlcUrl = 'https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar';
const tlcDigest = '936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88';

async function check(directory: string, signal: AbortSignal): Promise<number> {
  function run(command: string, args: string[], log?: number): Promise<number> {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        cwd: directory,
        signal,
        stdio: log === undefined ? 'inherit' : ['inherit', log, log],
      });
      let failure: Error | undefined;
      child.once('error', (error) => {
        failure = error;
      });
      // On cancellation, wait for the child to close before removing its files.
      child.once('close', (status, terminationSignal) => {
        if (failure) reject(failure);
        else if (status === null)
          reject(new Error(`${command} terminated by ${terminationSignal}`));
        else resolve(status);
      });
    });
  }

  const jarName = 'tla2tools.jar';
  const jar = join(directory, jarName);
  const localJar = process.env.TLA2TOOLS_JAR;
  if (localJar) copyFileSync(localJar, jar);
  else {
    const status = await run('curl', [
      '--fail',
      '--location',
      '--silent',
      '--show-error',
      '--max-time',
      '60',
      tlcUrl,
      '--output',
      jar,
    ]);
    if (status !== 0) return status;
  }
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(jar, { signal })) digest.update(chunk);
  if (digest.digest('hex') !== tlcDigest) throw new Error('TLC v1.7.4 JAR checksum mismatch');

  const model = 'OwnedReadCredit.tla';
  const config = 'OwnedReadCredit.cfg';
  const stagedConfig = join(directory, config);
  copyFileSync(join(import.meta.dirname, model), join(directory, model));
  copyFileSync(join(import.meta.dirname, config), stagedConfig);

  function runTlc(metadir: string, log?: number): Promise<number> {
    return run(
      'java',
      [
        '-XX:+UseParallelGC',
        '-Xmx512m',
        '-cp',
        jarName,
        'tlc2.TLC',
        '-workers',
        '1',
        '-fp',
        '0',
        '-coverage',
        '1',
        '-metadir',
        metadir,
        model,
      ],
      log
    );
  }

  const status = await runTlc('model');
  if (status !== 0) return status;

  console.log('\nEarly-return control (expect CreditConservation violation)');
  writeFileSync(
    stagedConfig,
    readFileSync(stagedConfig, 'utf8').replace('EarlyReturn = FALSE', 'EarlyReturn = TRUE')
  );
  const controlLog = join(directory, 'control.log');
  const log = openSync(controlLog, 'wx');
  let controlStatus: number;
  try {
    controlStatus = await runTlc('control', log);
  } finally {
    closeSync(log);
  }
  const output = readFileSync(controlLog);
  process.stdout.write(output);
  // TLC 2.19 exits 12 for an invariant violation.
  if (controlStatus !== 12 || !output.includes('Invariant CreditConservation is violated')) {
    throw new Error('Early-return control did not produce the expected counterexample');
  }
  return 0;
}

const controller = new AbortController();
const cancel = (signal: NodeJS.Signals): void => controller.abort(signal);
const scratch = mkdtempSync(join(tmpdir(), 'owned-read-credit-'));
process.on('SIGINT', cancel);
process.on('SIGTERM', cancel);
try {
  process.exitCode = await check(scratch, controller.signal);
} catch (error) {
  if (controller.signal.aborted) {
    process.exitCode = controller.signal.reason === 'SIGINT' ? 130 : 143;
  } else {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
  process.off('SIGINT', cancel);
  process.off('SIGTERM', cancel);
}
