// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

import type { Browser } from '@playwright/test';

import { CONVERSION_MEMORY_BUDGET_BYTES } from '../../src/utils/constants.ts';
import { parseGifDelaysCs } from '../windows/gif-playback.ts';
import {
  instrumentOwnedInstance,
  parseAnimatedWebp,
} from '../windows/helpers/owned-vp8-product.ts';
import { choose, installMotionObserver } from '../windows/motion-signature.ts';

export const digest = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
export type Engine = 'gif' | 'vp8';

declare global {
  interface Window {
    codecClock: { start: number; ready: number; url: string };
  }
}

type Completion = {
  completes: { requestId: string }[];
  encodingProgress: Record<string, unknown> | null;
  retainedRoute: { requestId: string; gifRetainedWasmCapacityBytes: number } | null;
};

export function workerExecutionCapacity(engine: Engine, worker: Completion): number {
  const progress = worker.encodingProgress;
  const completedRequest = (requestId: unknown) =>
    typeof requestId === 'string' &&
    requestId.length > 0 &&
    worker.completes.some((completion) => completion.requestId === requestId);
  const positiveInteger = (value: unknown): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
  const boundedCapacity = (value: unknown) =>
    positiveInteger(value) && value <= CONVERSION_MEMORY_BUDGET_BYTES ? value : 0;

  if (
    engine === 'gif' &&
    worker.retainedRoute &&
    completedRequest(worker.retainedRoute.requestId)
  ) {
    const retained = boundedCapacity(worker.retainedRoute.gifRetainedWasmCapacityBytes);
    if (retained) return retained;
  }

  if (!progress || !completedRequest(progress.requestId)) return 0;
  return engine === 'vp8'
    ? positiveInteger(progress.ownedVp8Frames) && positiveInteger(progress.ownedVp8Steps)
      ? boundedCapacity(progress.ownedVp8PeakActualLinearCapacityBytes)
      : 0
    : positiveInteger(progress.encodedFrames)
      ? boundedCapacity(progress.gifPooledWasmCapacityBytes)
      : 0;
}

function installClock(vp8: boolean) {
  if (vp8) Object.defineProperty(OffscreenCanvas.prototype, 'convertToBlob', { value: undefined });
  const clock = { start: 0, ready: 0, url: '' };
  window.codecClock = clock;
  document.addEventListener(
    'click',
    (event) => {
      if (
        event.isTrusted &&
        event.target instanceof Element &&
        event.target.closest('[data-testid="convert-button"]')
      ) {
        clock.start = performance.now();
      }
    },
    true
  );
  const create = URL.createObjectURL;
  URL.createObjectURL = function (data) {
    const url = create.call(URL, data);
    if (clock.start && data instanceof Blob && data.type === (vp8 ? 'image/webp' : 'image/gif'))
      clock.url = url;
    return url;
  };
  new MutationObserver(() => {
    if (!clock.url || clock.ready) return;
    const link = document.querySelector<HTMLAnchorElement>(
      '[data-testid="download-result-button"]'
    );
    if (
      link?.href === clock.url &&
      link.getClientRects().length &&
      getComputedStyle(link).visibility === 'visible'
    )
      clock.ready = performance.now();
  }).observe(document, { attributes: true, childList: true, subtree: true });
}

export async function convert(
  browser: Browser,
  origin: string,
  file: string,
  engine: Engine,
  binary: Buffer,
  delay: number,
  diagnose: boolean
) {
  const context = await browser.newContext({
    locale: 'en-US',
    serviceWorkers: 'block',
    acceptDownloads: true,
  });
  try {
    const vp8 = engine === 'vp8';
    const target = vp8
      ? /^\/assets\/owned-vp8-[\w-]+\.wasm$/
      : /^\/assets\/gif-scalar-quantizer-[\w-]+\.wasm$/;
    let loads = 0;
    let delayMs = 0;
    await context.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (!target.test(url.pathname)) return route.continue();
      loads++;
      if (delay) {
        const start = performance.now();
        await sleep(delay);
        delayMs = performance.now() - start;
      }
      await route.fulfill({
        body: binary,
        contentType: 'application/wasm',
        headers: { 'Cache-Control': 'no-store' },
      });
    });
    await context.addInitScript(installClock, vp8);
    if (diagnose) {
      await context.addInitScript(
        installMotionObserver,
        vp8 ? { ownedVp8PoolCapacityLimit: CONVERSION_MEMORY_BUDGET_BYTES } : undefined
      );
      if (vp8) await context.addInitScript(instrumentOwnedInstance);
    }
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));
    assert((await page.goto(origin, { waitUntil: 'load' }))?.ok());
    assert(await page.evaluate(() => crossOriginIsolated));
    await page.getByTestId('file-input').setInputFiles(file);
    await page.waitForFunction(() => {
      const b = document.querySelector<HTMLButtonElement>('[data-testid="convert-button"]');
      return b && !b.disabled;
    });
    for (const [group, value] of [
      ['format', vp8 ? 'webp' : 'gif'],
      ['quality', vp8 ? 'low' : 'medium'],
      ['scale', '1'],
      ['smart-frame-skip', 'off'],
    ] as const)
      await choose(page, group, value);
    assert.equal(loads, 0, 'Engine loaded before click');
    await page.getByTestId('convert-button').click();
    const confirm = page.getByTestId('modal-confirm-button');
    if (await confirm.isVisible()) await confirm.click();
    await page.waitForFunction(
      () =>
        window.codecClock.ready ||
        document.querySelector('[data-testid="error-display"]')?.getClientRects().length,
      undefined,
      { timeout: 60000 }
    );
    const clock = await page.evaluate(() => window.codecClock);
    assert(clock.start > 0 && clock.ready > clock.start, 'No matching publication');
    assert.equal(loads, 1, 'Expected one engine load');
    const saved = page.waitForEvent('download');
    await page.getByTestId('download-result-button').click();
    const output = await readFile(await (await saved).path());
    const durations = vp8
      ? parseAnimatedWebp(output).frames.map((f) => f.durationMs)
      : parseGifDelaysCs(output).map((cs) => cs * 10);
    const duration = durations.reduce((a, b) => a + b, 0);
    assert(
      durations.length > 1 && Math.abs(duration - 1500) <= 150,
      'Unexpected animation timeline'
    );
    const evidence = diagnose
      ? await page.evaluate(() => {
          const observer = Reflect.get(window, '__wmcMotionObserver');
          const probe = Reflect.get(window, '__wmcVp8AbiProbe');
          return {
            workers: observer.workers as Completion[],
            ownedVp8PoolCapacity: observer.ownedVp8PoolCapacity as number,
            mainVp8Capacity:
              probe?.successfulBeginCalls > 0 && probe.stepCalls > 0
                ? (probe.records.find((record: { stepCalls: number }) => record.stepCalls > 0)
                    ?.peakCapacityBytes as number | undefined)
                : undefined,
          };
        })
      : null;
    const capacity = evidence
      ? Math.max(
          0,
          ...evidence.workers.map((worker) => workerExecutionCapacity(engine, worker)),
          vp8 ? evidence.ownedVp8PoolCapacity : 0,
          vp8 ? (evidence.mainVp8Capacity ?? 0) : 0
        )
      : null;
    if (diagnose)
      assert(
        capacity && Number.isSafeInteger(capacity) && capacity > 0,
        'Missing WASM execution evidence'
      );
    assert.deepEqual(errors, []);
    return {
      ms: clock.ready - clock.start,
      delayMs,
      capacity,
      bytes: output.length,
      sha256: digest(output),
      frames: durations.length,
      duration,
    };
  } finally {
    await context.close();
  }
}
