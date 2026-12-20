// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

import type { Browser } from '@playwright/test';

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
    if (diagnose)
      await context.addInitScript(vp8 ? instrumentOwnedInstance : installMotionObserver);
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
    const capacity = diagnose
      ? ((await page.evaluate((webp) => {
          if (webp) {
            const probe = Reflect.get(window, '__wmcVp8AbiProbe');
            return probe.successfulBeginCalls > 0 && probe.stepCalls > 0
              ? probe.records[0]?.peakCapacityBytes
              : 0;
          }
          const worker = Reflect.get(window, '__wmcMotionObserver').workers[0];
          return worker?.retainedRoute?.gifRetainedWasmCapacityBytes;
        }, vp8)) as number)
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
