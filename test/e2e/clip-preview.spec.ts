// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { expect, test, type Page } from '@playwright/test';

import { injectTestFile } from './fixtures/test-helpers';

async function loadMarkedClip(page: Page) {
  await page.addInitScript(() => localStorage.setItem('dropconvert.locale', 'en'));
  await page.goto('/');
  await injectTestFile(page, 'test-video-contract-loop.mp4');
  await page.waitForFunction(() => {
    const video = document.querySelector('video#selection-preview-video');
    return video instanceof HTMLVideoElement && video.readyState >= 2;
  });
  await page.evaluate(() => {
    const original = CanvasRenderingContext2D.prototype.drawImage;
    const markerState = window as Window & { previewMarkers?: number[] };
    markerState.previewMarkers = [];
    // Read each image after it is painted to the visible preview surface.
    CanvasRenderingContext2D.prototype.drawImage = function (
      this: CanvasRenderingContext2D,
      ...args: unknown[]
    ) {
      Reflect.apply(original, this, args);
      if (
        this.canvas.hidden ||
        !this.canvas.closest('[data-testid="selection-preview-player"]') ||
        this.canvas.width !== 128 ||
        this.canvas.height !== 96
      ) {
        return;
      }
      const row = this.getImageData(0, 88, 128, 1).data;
      let marker = 0;
      for (let bit = 0; bit < 8; bit++) {
        if (row[(bit * 16 + 8) * 4]! > 100) marker |= 1 << bit;
      }
      markerState.previewMarkers!.push(marker);
    };
  });
}

async function markers(page: Page) {
  return page.evaluate(
    () => (window as Window & { previewMarkers?: number[] }).previewMarkers ?? []
  );
}

async function editRange(page: Page, start: string, end?: string) {
  const startInput = page.locator('#trim-start-input');
  await startInput.fill(start);
  await startInput.press('Enter');
  if (end !== undefined) {
    const endInput = page.locator('#trim-end-input');
    await endInput.fill(end);
    await endInput.press('Enter');
  }
}

function countTransitions(
  ids: number[],
  from: (value: number) => boolean,
  to: (value: number) => boolean
) {
  return ids.filter((id, index) => index > 0 && from(ids[index - 1]!) && to(id)).length;
}

test('source repeat returns from the selected tail to its head', async ({ page }) => {
  await loadMarkedClip(page);
  await editRange(page, '0.5', '0.8');
  const repeat = page.getByTestId('trim-repeat-preview-button');
  await repeat.click();
  const wraps = (ids: number[]) =>
    countTransitions(
      ids,
      (id) => id >= 39,
      (id) => id < 39
    );
  await expect.poll(async () => wraps(await markers(page))).toBeGreaterThanOrEqual(2);
  await repeat.click();
  const seen = await markers(page);
  expect(seen.filter((id) => id < 30 || id >= 48)).toEqual([]);
  await expect(repeat).toHaveAttribute('aria-pressed', 'false');
});

for (const candidate of [false, true]) {
  test(`source ${candidate ? 'candidate' : 'join'} cycles through tail and head windows`, async ({
    page,
  }) => {
    await loadMarkedClip(page);
    if (candidate) {
      const panel = page.getByTestId('clip-analysis');
      await panel.getByText('Find loop').click();
      await panel.getByRole('button', { name: /End at 4.266667/ }).click();
    } else {
      await editRange(page, '1', '3');
    }
    const preview = page.getByTestId(
      candidate ? 'trim-candidate-preview-button' : 'trim-join-preview-button'
    );
    const head = (id: number) => (candidate ? id < 30 : id >= 60 && id < 90);
    const tail = (id: number) => (candidate ? id >= 226 : id >= 150 && id < 180);
    await preview.click();
    await expect
      .poll(async () => countTransitions(await markers(page), tail, head))
      .toBeGreaterThanOrEqual(2);
    await preview.click();
    expect((await markers(page)).filter((id) => !head(id) && !tail(id))).toEqual([]);
    if (candidate) await expect(page.locator('#trim-end-input')).toHaveValue('0:05.0');
  });
}

test('source repeat resumes after EOF', async ({ page }) => {
  await loadMarkedClip(page);
  await editRange(page, '4.8');
  const repeat = page.getByTestId('trim-repeat-preview-button');
  await repeat.click();
  // The 300-frame fixture stores the marker modulo 256.
  const wraps = (ids: number[]) =>
    countTransitions(
      ids,
      (id) => id >= 38,
      (id) => id < 38
    );
  await expect.poll(async () => wraps(await markers(page))).toBeGreaterThanOrEqual(2);
  await repeat.click();
  expect((await markers(page)).filter((id) => id < 32 || id >= 44)).toEqual([]);
});

test('source join of a one-frame interval paints only that frame', async ({ page }) => {
  await loadMarkedClip(page);
  await editRange(page, '1', '1.016667');
  const join = page.getByTestId('trim-join-preview-button');
  await join.click();
  await expect.poll(async () => (await markers(page)).length).toBeGreaterThanOrEqual(2);
  await join.click();
  expect(new Set(await markers(page))).toEqual(new Set([60]));
});
