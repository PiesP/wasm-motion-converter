// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { expect, test, type Page } from '@playwright/test';

import {
  clickConvert,
  downloadResult,
  injectTestFile,
  setFormat,
  setQuality,
  setScale,
  setSmartFrameSkip,
  waitForConversionComplete,
} from './fixtures/test-helpers';

async function readMarkers(page: Page, bytes: Buffer, format: 'gif' | 'webp') {
  return page.evaluate(
    async ({ data, type }) => {
      const decoder = new ImageDecoder({ data: new Uint8Array(data), type, preferAnimation: true });
      try {
        await decoder.tracks.ready;
        const track = decoder.tracks.selectedTrack!;
        const canvas = new OffscreenCanvas(128, 96);
        const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
        const ids: number[] = [];
        const delays: number[] = [];
        for (let i = 0; i < track.frameCount; i++) {
          const { image } = await decoder.decode({ frameIndex: i });
          try {
            ctx.drawImage(image, 0, 0);
            const row = ctx.getImageData(0, 88, 128, 1).data;
            let id = 0;
            for (let bit = 0; bit < 8; bit++) if (row[(bit * 16 + 8) * 4]! > 100) id |= 1 << bit;
            ids.push(id);
            delays.push((image.duration ?? 0) / 1000);
          } finally {
            image.close();
          }
        }
        return { ids, delays, repetitions: track.repetitionCount };
      } finally {
        decoder.close();
      }
    },
    { data: Array.from(bytes), type: 'image/' + format }
  );
}

for (const fps of [30, 60, 20]) {
  const format = fps === 20 ? 'gif' : 'webp';
  test('saved ' + format + ' at ' + fps + ' fps respects a precise loop', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('dropconvert.locale', 'en'));
    await page.goto('/');
    await injectTestFile(page, 'test-video-contract-loop.mp4');
    await setFormat(page, format);
    await setScale(page, '100%');
    await setSmartFrameSkip(page, 'off');
    const selector = page.getByTestId('frame-rate-select');
    await selector.selectOption(String(fps));
    await setQuality(page, 'high');
    await expect(selector).toHaveValue(String(fps));
    const start = page.locator('#trim-start-input');
    const end = page.locator('#trim-end-input');
    const panel = page.getByTestId('clip-analysis');
    if (fps === 60) {
      await page.getByTestId('trim-start-frame-next').click();
      await expect(start).toHaveValue('0:00.016667');
      await page.getByTestId('trim-start-frame-previous').click();
      await expect(start).toHaveValue('0:00.0');
      await panel.getByText('Find loop').click();
      await panel.getByText('Stop', { exact: true }).click();
      await expect(panel.getByText('Apply')).toHaveCount(0);
      await panel.getByText('Find loop').click();
      await panel.getByRole('button', { name: /End at 4.266667/ }).click();
      await expect(end).toHaveValue('0:05.0');
      await panel.getByText('Dismiss').click();
      await expect(end).toHaveValue('0:05.0');
      await panel.getByText('Find loop').click();
      await panel.getByRole('button', { name: /End at 4.266667/ }).click();
      await panel.getByText('Apply').click();
      await panel.getByText('Suggest FPS').click();
      await expect(panel.getByText('Apply')).toBeVisible();
      await panel.getByText('Dismiss').click();
    } else {
      await end.fill('4.266667');
      await end.press('Enter');
    }
    await expect(selector).toHaveValue(String(fps));
    await expect(end).toHaveValue('0:04.266667');
    await clickConvert(page);
    expect(await waitForConversionComplete(page)).toBe('done');
    const output = await downloadResult(page);
    const saved = await readMarkers(page, output, format);
    expect(saved.ids).toEqual(
      Array.from({ length: Math.ceil((256 * fps) / 60) }, (_, i) => (i * 60) / fps)
    );
    expect(saved.delays.reduce((a, b) => a + b, 0)).toBe(format === 'gif' ? 4270 : 4267);
    expect(saved.repetitions).toBe(Infinity);
    if (fps === 60) expect(saved.delays.every((ms) => ms === 16 || ms === 17)).toBe(true);
  });
}

test('recommendations respect the current file, range, and format', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('dropconvert.locale', 'en'));
  await page.goto('/');
  await injectTestFile(page, 'test-video-contract-loop.mp4');
  await setFormat(page, 'webp');
  await setSmartFrameSkip(page, 'off');
  const selector = page.getByTestId('frame-rate-select');
  const panel = page.getByTestId('clip-analysis');
  const end = page.locator('#trim-end-input');
  const find = panel.getByText('Find loop');
  const suggest = panel.getByText('Suggest FPS');
  await find.click();
  await end.fill('2.04');
  await end.press('Enter');
  await expect(panel.getByRole('progressbar')).toHaveCount(0);
  await expect(panel.getByText('Apply')).toHaveCount(0);
  await suggest.click();
  await expect(panel.getByText('Apply')).toBeVisible();
  await selector.selectOption('30');
  await expect(panel.getByText('Apply')).toHaveCount(0);
  await suggest.click();
  await panel.getByText('Apply').click();
  await expect(end).toHaveValue('0:02.04');
  await expect(selector).toHaveValue('60');
  await expect(page.getByTestId('option-smart-frame-skip-off').locator('input')).toBeChecked();
  await find.click();
  await injectTestFile(page, 'test-video-contract-loop.mp4');
  await expect(end).toHaveValue('0:05.0');
  await expect(selector).toHaveValue('60');
  await expect(panel.getByText('Apply')).toHaveCount(0);
  await expect(panel.getByRole('progressbar')).toHaveCount(0);
});
