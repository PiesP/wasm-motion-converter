// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { expect, test } from '@playwright/test';

import { parseGifDelaysCs } from '../../validation/windows/gif-playback.ts';
import {
  clickConvert,
  downloadResult,
  injectTestFile,
  runConversion,
  setFormat,
  setQuality,
  setScale,
  setSmartFrameSkip,
  waitForConversionComplete,
} from './fixtures/test-helpers';
import { validateFileMagic } from './fixtures/verify';

const FIXTURE = 'test-video-ci-h264.mp4';

const PREVIEW_VIEWPORTS = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'narrow', width: 390, height: 844 },
] as const;

test('a future settings record survives app startup and a visible edit', async ({ page }) => {
  const browserErrors: string[] = [];
  page.on('pageerror', (error) => browserErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') browserErrors.push(message.text());
  });
  const futureRecord = JSON.stringify({
    __schemaVersion: 5,
    format: 'gif',
    quality: 'high',
    scale: 1,
    trimStart: 0,
    trimEnd: 0,
    smartFrameSkip: 'off',
    futureEncoderOption: { mode: 'new' },
  });
  await page.addInitScript(() => localStorage.setItem('dropconvert.locale', 'en'));
  await page.addInitScript(
    (record) => localStorage.setItem('conversion-settings', record),
    futureRecord
  );
  await page.goto('/');
  await expect(page.getByTestId('settings-persistence-notice')).toContainText(
    'Changes here will not be saved'
  );
  await page.waitForTimeout(650);
  expect(await page.evaluate(() => localStorage.getItem('conversion-settings'))).toBe(futureRecord);
  await setQuality(page, 'low');
  await expect(page.locator('input[name="quality"][value="low"]')).toBeChecked();
  await page.waitForTimeout(650);
  expect(await page.evaluate(() => localStorage.getItem('conversion-settings'))).toBe(futureRecord);
  const screenshotPath = test.info().outputPath('future-settings-notice.png');
  await page.screenshot({ path: screenshotPath, fullPage: true });
  await test.info().attach('future-settings-notice', {
    path: screenshotPath,
    contentType: 'image/png',
  });
  expect(browserErrors).toEqual([]);
});

test('invalid visible trim blocks Convert until the edited range is submitted', async ({
  page,
}) => {
  await page.goto('/');
  await injectTestFile(page, FIXTURE);
  await setFormat(page, 'gif');
  await setQuality(page, 'low');
  await setScale(page, '50%');

  const start = page.locator('#trim-start-input');
  const end = page.locator('#trim-end-input');
  await start.fill('0.2');
  await start.press('Enter');
  await end.fill('0.9');
  await end.press('Enter');
  await start.fill('0.95');
  await start.press('Tab');
  await expect(start).toHaveAttribute('aria-invalid', 'true');

  await clickConvert(page);
  await expect(start).toBeFocused();
  await expect(start).toHaveValue('0.95');
  await expect(page.getByTestId('result-section')).toHaveCount(0);
  await expect(page.getByTestId('stop-conversion-button')).toHaveCount(0);
  await expect
    .poll(() => page.evaluate(() => window.__TEST_HELPERS__?.getSettings().trimStart))
    .toBe(0.2);

  await start.fill('0.4');
  await clickConvert(page);
  expect(await waitForConversionComplete(page)).toBe('done');
  const gif = await downloadResult(page);
  expect(validateFileMagic(gif, 'gif')).toMatchObject({ valid: true });
  const durationSeconds = parseGifDelaysCs(gif).reduce((sum, delay) => sum + delay, 0) / 100;
  expect(durationSeconds).toBeGreaterThanOrEqual(0.4);
  expect(durationSeconds).toBeLessThanOrEqual(0.7);
});

/** Independently read the loop metadata emitted by the ordinary conversion path. */
function readPlaybackCount(output: Buffer, format: 'gif' | 'webp'): number {
  if (format === 'gif') {
    const packed = output[10]!;
    const offset = 13 + ((packed & 0x80) !== 0 ? 3 * (1 << ((packed & 7) + 1)) : 0);
    if (output[offset] === 0x21 && output[offset + 1] === 0xf9) return 1;
    expect(output.subarray(offset, offset + 3)).toEqual(Buffer.from([0x21, 0xff, 11]));
    expect(output.toString('ascii', offset + 3, offset + 14)).toBe('NETSCAPE2.0');
    expect(output.subarray(offset + 14, offset + 16)).toEqual(Buffer.from([3, 1]));
    expect(output[offset + 18]).toBe(0);
    const repeat = output.readUInt16LE(offset + 16);
    return repeat === 0 ? 0 : repeat + 1;
  }

  let count: number | undefined;
  for (let offset = 12; offset + 8 <= output.length;) {
    const size = output.readUInt32LE(offset + 4);
    expect(offset + 8 + size).toBeLessThanOrEqual(output.length);
    if (output.toString('ascii', offset, offset + 4) === 'ANIM') {
      expect(count).toBeUndefined();
      expect(size).toBe(6);
      count = output.readUInt16LE(offset + 12);
    }
    offset += 8 + size + (size & 1);
  }
  expect(count).toBeDefined();
  return count!;
}

for (const format of ['gif', 'webp'] as const) {
  test(`writes finite playback counts into ordinary saved ${format.toUpperCase()} files`, async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.goto('/');
    await injectTestFile(page, FIXTURE);
    await setFormat(page, format);
    await setQuality(page, 'low');
    await setScale(page, '50%');
    const convert = page.getByTestId('convert-button');

    await page.getByTestId('option-playback-count-once').click();
    await clickConvert(page);
    expect(await waitForConversionComplete(page)).toBe('done');
    const once = await downloadResult(page);
    expect(readPlaybackCount(once, format)).toBe(1);
    await expect(page.locator('[data-result-play-count="1"]')).toBeVisible();

    await page.getByTestId('option-playback-count-custom').click();
    const input = page.getByTestId('custom-playback-count');
    await input.fill('');
    await expect(input).toHaveAttribute('aria-invalid', 'true');
    await expect(convert).toBeDisabled();
    await input.fill('65536');
    await expect(convert).toBeDisabled();
    await input.fill('3');
    await expect(input).toHaveAttribute('aria-invalid', 'false');
    await expect(convert).toBeEnabled();
    // Editing settings must not relabel the already-created result.
    await expect(page.locator('[data-result-play-count="1"]')).toBeVisible();

    await clickConvert(page);
    expect(await waitForConversionComplete(page)).toBe('done');
    const custom = await downloadResult(page);
    expect(readPlaybackCount(custom, format)).toBe(3);
    await expect(page.locator('[data-result-play-count="3"]')).toBeVisible();
    const download = page.getByTestId('download-result-button');
    const href = await download.getAttribute('href');
    const preview = page.getByTestId('result-image');
    const initialSrc = await preview.getAttribute('src');
    await page.getByTestId('result-preview-replay').click();
    await expect(preview).not.toHaveAttribute('src', initialSrc!);
    await expect(download).toHaveAttribute('href', href!);
    expect(await downloadResult(page)).toEqual(custom);
  });
}

test('Change video keeps the current selection on picker cancellation and preserves the result', async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem('dropconvert.locale', 'en'));
  await page.goto('/');
  await injectTestFile(page, FIXTURE);
  await setFormat(page, 'gif');
  await setQuality(page, 'low');
  await setScale(page, '50%');
  const start = page.locator('#trim-start-input');
  const end = page.locator('#trim-end-input');
  await start.fill('0.2');
  await start.press('Enter');
  await end.fill('0.9');
  await end.press('Enter');
  await clickConvert(page);
  expect(await waitForConversionComplete(page)).toBe('done');
  const firstOutput = await downloadResult(page);
  const firstHref = await page.getByTestId('download-result-button').getAttribute('href');
  const change = page.getByTestId('change-file-button');
  const bounds = await change.boundingBox();
  expect(bounds?.width).toBeGreaterThanOrEqual(44);
  expect(bounds?.height).toBeGreaterThanOrEqual(44);

  const cancelledPicker = page.waitForEvent('filechooser');
  await change.click();
  await (await cancelledPicker).setFiles([]);
  await expect(page.getByTestId('selection-preview-player')).toBeVisible();
  await expect(start).toHaveValue('0:00.2');
  await expect(end).toHaveValue('0:00.9');
  await expect(page.getByTestId('download-result-button')).toHaveAttribute('href', firstHref!);
  expect(await downloadResult(page)).toEqual(firstOutput);

  const replacementPicker = page.waitForEvent('filechooser');
  await change.focus();
  await page.keyboard.press('Enter');
  await (await replacementPicker).setFiles(`public/${FIXTURE}`);
  await expect(page.getByTestId('convert-button')).toBeEnabled();
  await expect(start).toHaveValue('0:00.0');
  await expect(end).toHaveValue('0:01.0');
  expect(await downloadResult(page)).toEqual(firstOutput);

  const unsupportedPicker = page.waitForEvent('filechooser');
  await change.click();
  await (
    await unsupportedPicker
  ).setFiles({
    name: 'unsupported.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('not video'),
  });
  await expect(page.getByTestId('error-display')).toBeVisible();
  await expect(page.getByText('Video selected')).toHaveCount(0);
  await expect(page.getByTestId('error-retry-button')).toHaveCount(0);
  const selectDifferent = page.getByTestId('error-select-different-fallback-button');
  await expect(selectDifferent).toBeFocused();
  await selectDifferent.click();
  await expect(page.getByTestId('choose-file-button')).toBeFocused();
  expect(await downloadResult(page)).toEqual(firstOutput);
});

test('sharing settings preserve the selected format and clip and allow manual changes', async ({
  page,
}) => {
  const browserErrors: string[] = [];
  page.on('pageerror', (error) => browserErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') browserErrors.push(message.text());
  });
  await page.goto('/');
  await injectTestFile(page, FIXTURE);
  await setFormat(page, 'webp');
  await setQuality(page, 'high');
  await setScale(page, '100%');
  await setSmartFrameSkip(page, 'low');

  const startInput = page.locator('#trim-start-input');
  const endInput = page.locator('#trim-end-input');
  await startInput.fill('0:00.2');
  await startInput.press('Enter');
  await endInput.fill('0:00.9');
  await endInput.press('Enter');

  const sharingButton = page.getByTestId('sharing-settings-button');
  await page.getByTestId('sharing-settings').locator('summary').click();
  await sharingButton.focus();
  await page.keyboard.press('Enter');
  await expect(sharingButton).toBeDisabled();
  await expect(page.locator('input[name="quality"][value="low"]')).toBeChecked();
  await expect(page.locator('input[name="scale"][value="0.5"]')).toBeChecked();
  await expect(page.locator('input[name="format"][value="webp"]')).toBeChecked();
  await expect(startInput).toHaveValue('0:00.2');
  await expect(endInput).toHaveValue('0:00.9');
  await expect(page.getByTestId('result-section')).not.toBeVisible();
  await expect(page.getByTestId('convert-button')).toBeEnabled();

  const expectedSettings = {
    format: 'webp',
    quality: 'low',
    scale: 0.5,
    trimStart: 0.2,
    trimEnd: 0.9,
    smartFrameSkip: 'low',
  };
  await expect
    .poll(() => page.evaluate(() => window.__TEST_HELPERS__?.getSettings()))
    .toMatchObject(expectedSettings);
  await expect
    .poll(() =>
      page.evaluate(() => JSON.parse(localStorage.getItem('conversion-settings') ?? '{}'))
    )
    .toMatchObject(expectedSettings);
  const screenshotPath = test.info().outputPath('sharing-settings.png');
  await page.screenshot({ path: screenshotPath, fullPage: true });
  await test.info().attach('sharing-settings', {
    path: screenshotPath,
    contentType: 'image/png',
  });

  await clickConvert(page);
  expect(await waitForConversionComplete(page)).toBe('done');
  await expect(page.locator('[data-result-resolution]')).toHaveText('80×45');
  expect(validateFileMagic(await downloadResult(page), 'webp')).toMatchObject({ valid: true });

  await setQuality(page, 'high');
  await expect(sharingButton).toBeEnabled();
  await expect(page.getByTestId('result-section')).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(() => JSON.parse(localStorage.getItem('conversion-settings') ?? '{}').quality)
    )
    .toBe('high');
  await page.reload();
  await expect(page.locator('input[name="quality"][value="high"]')).toBeChecked();
  await expect(page.locator('input[name="scale"][value="0.5"]')).toBeChecked();
  await expect(page.locator('input[name="format"][value="webp"]')).toBeChecked();
  expect(browserErrors).toEqual([]);
});

test('keeps manual FPS independent across format, quality, sharing and reload', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await setFormat(page, 'webp');
  await page.getByTestId('advanced-settings').locator('summary').click();
  const rate = page.getByTestId('frame-rate-select');
  await rate.selectOption('60');
  await setQuality(page, 'high');
  await expect(rate).toHaveValue('60');
  await setFormat(page, 'gif');
  await expect(rate).toHaveValue('');
  await expect(rate.locator('option[value="60"]')).toHaveCount(0);
  await rate.selectOption('15');
  await setFormat(page, 'webp');
  await expect(rate).toHaveValue('60');
  await page.getByTestId('sharing-settings').locator('summary').click();
  await page.getByTestId('sharing-settings-button').click();
  await expect(rate).toHaveValue('60');
  await expect
    .poll(() =>
      page.evaluate(() => JSON.parse(localStorage.getItem('conversion-settings') ?? '{}'))
    )
    .toMatchObject({ quality: 'low', gifFps: 15, webpFps: 60 });
  await page.reload();
  await page.getByTestId('advanced-settings').locator('summary').click();
  await expect(rate).toHaveValue('60');
  await rate.focus();
  await rate.press('Home');
  await expect(rate).toHaveValue('');
  await setFormat(page, 'gif');
  await expect(rate).toHaveValue('15');
});

test('downloads one second of distinct WebP frames at manual 30 and 60 fps', async ({ page }) => {
  await page.goto('/');
  await injectTestFile(page, 'test-video-ci-marked-60fps.mp4');
  await setFormat(page, 'webp');
  await setQuality(page, 'low');
  await setScale(page, '100%');
  await setSmartFrameSkip(page, 'off');
  const rate = page.getByTestId('frame-rate-select');
  for (const [target, step, allowedHolds] of [
    [30, 2, [33, 34]],
    [60, 1, [16, 17]],
  ] as const) {
    await rate.selectOption(String(target));
    await clickConvert(page);
    expect(await waitForConversionComplete(page)).toBe('done');
    const output = await downloadResult(page);
    const frames = await page.evaluate(async (encoded) => {
      const decoder = new ImageDecoder({ data: Uint8Array.from(encoded), type: 'image/webp' });
      const canvas = new OffscreenCanvas(96, 64);
      const context = canvas.getContext('2d', { willReadFrequently: true })!;
      const frames: { duration: number | null; red: number }[] = [];
      try {
        await decoder.tracks.ready;
        const track = decoder.tracks.selectedTrack!;
        for (let frameIndex = 0; frameIndex < track.frameCount; frameIndex++) {
          const { image } = await decoder.decode({ frameIndex });
          try {
            context.drawImage(image, 0, 0);
            frames.push({
              duration: image.duration,
              red: context.getImageData(48, 32, 1, 1).data[0]!,
            });
          } finally {
            image.close();
          }
        }
      } finally {
        decoder.close();
      }
      return frames;
    }, Array.from(output));
    expect(frames).toHaveLength(target);
    expect(frames.reduce((sum, frame) => sum + (frame.duration ?? 0), 0)).toBe(1_000_000);
    frames.forEach(({ duration, red }, index) => {
      expect(allowedHolds as readonly number[]).toContain((duration ?? 0) / 1000);
      const sourceMarker = (((index * step * 79) % 220) * 255) / 219;
      expect(Math.abs(red - sourceMarker)).toBeLessThan(10);
    });
    await expect(page.locator('[data-result-requested-fps]')).toContainText(String(target));
  }
  await setQuality(page, 'high');
  await expect(rate).toHaveValue('60');
  await rate.selectOption('30');
  await expect(page.locator('[data-result-requested-fps]')).toContainText('60');
});

test.describe('CI codec smoke', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
  });

  for (const format of ['gif', 'webp'] as const) {
    test(`converts a generated H.264 fixture to ${format.toUpperCase()}`, async ({ page }) => {
      await page.setViewportSize(
        format === 'webp' ? { width: 390, height: 844 } : { width: 1280, height: 900 }
      );
      const result = await runConversion(page, {
        file: FIXTURE,
        format,
        quality: 'low',
        scale: '50%',
        timeoutMs: 120_000,
      });

      expect(result.error).toBeNull();
      expect(result.state).toBe('done');

      const preview = page.locator('[data-testid="result-image"]');
      await expect(preview).toBeVisible();
      await expect
        .poll(() =>
          preview.evaluate((image) => ({
            width: (image as HTMLImageElement).naturalWidth,
            height: (image as HTMLImageElement).naturalHeight,
          }))
        )
        .toEqual({ width: 80, height: 45 });

      const resultSummary = page.locator('[data-testid="result-summary"]');
      await expect(resultSummary.locator('[data-result-resolution]')).toHaveText('80×45');
      await expect(resultSummary.locator('[data-result-output-size]')).not.toHaveText('');

      const downloadButton = page.locator('[data-testid="download-result-button"]');
      await expect(downloadButton).toBeFocused();
      expect(
        await downloadButton.evaluate((button, image) => {
          const previewImage = document.querySelector(image);
          return previewImage
            ? Boolean(
                button.compareDocumentPosition(previewImage) & Node.DOCUMENT_POSITION_FOLLOWING
              )
            : false;
        }, '[data-testid="result-image"]')
      ).toBe(true);
      await expect
        .poll(() =>
          downloadButton.evaluate((button) => {
            const rect = button.getBoundingClientRect();
            return rect.top >= 0 && rect.bottom <= innerHeight;
          })
        )
        .toBe(true);

      const actualSizeButton = page.locator('[data-testid="preview-size-actual"]');
      const fitButton = page.locator('[data-testid="preview-size-fit"]');
      await expect(actualSizeButton).toHaveAttribute('aria-pressed', 'true');
      await expect(fitButton).toHaveAttribute('aria-pressed', 'false');
      await expect
        .poll(() =>
          preview.evaluate((image) => {
            const element = image as HTMLImageElement;
            const rect = element.getBoundingClientRect();
            return Math.min(rect.width / element.naturalWidth, rect.height / element.naturalHeight);
          })
        )
        .toBeLessThanOrEqual(1.01);

      await fitButton.click();
      await expect(fitButton).toHaveAttribute('aria-pressed', 'true');
      await expect
        .poll(() =>
          preview.evaluate((image) => {
            const element = image as HTMLImageElement;
            const rect = element.getBoundingClientRect();
            return Math.min(rect.width / element.naturalWidth, rect.height / element.naturalHeight);
          })
        )
        .toBeGreaterThan(1.1);
      await expect
        .poll(async () => {
          const value = await page
            .locator('[data-testid="preview-scale"]')
            .getAttribute('data-preview-scale');
          return Number.parseInt(value ?? '', 10);
        })
        .toBeGreaterThan(110);

      await actualSizeButton.click();
      await expect(actualSizeButton).toHaveAttribute('aria-pressed', 'true');
      await expect
        .poll(() =>
          preview.evaluate((image) => {
            const element = image as HTMLImageElement;
            const rect = element.getBoundingClientRect();
            return Math.min(rect.width / element.naturalWidth, rect.height / element.naturalHeight);
          })
        )
        .toBeLessThanOrEqual(1.01);

      const output = await downloadResult(page);
      const validation = validateFileMagic(output, format);
      expect(validation).toMatchObject({ valid: true });
      expect(readPlaybackCount(output, format)).toBe(0);
    });
  }
});

test.describe('Selected-range preview', () => {
  for (const viewport of PREVIEW_VIEWPORTS) {
    test(`keeps the ${viewport.name} playback control with the video`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await page.goto('/');
      await page.locator('[data-testid="file-input"]').setInputFiles(`public/${FIXTURE}`);
      await expect(page.locator('[data-testid="convert-button"]')).toBeEnabled();

      const startInput = page.locator('#trim-start-input');
      const endInput = page.locator('#trim-end-input');
      await startInput.fill('0:00.2');
      await startInput.press('Enter');
      await endInput.fill('0:00.9');
      await endInput.press('Enter');

      const player = page.locator('[data-testid="selection-preview-player"]');
      const video = player.locator('video');
      const previewButton = player.locator('[data-testid="trim-preview-button"]');
      await expect(player).toBeVisible();
      await expect(previewButton).toHaveAttribute('aria-controls', 'selection-preview-video');
      await page.waitForFunction(() => {
        const element = document.querySelector('#selection-preview-video');
        return element instanceof HTMLVideoElement && element.readyState >= 1;
      });

      await previewButton.focus();
      await page.keyboard.press('Space');
      await expect(previewButton).toHaveAttribute('aria-pressed', 'true');
      await expect
        .poll(
          () =>
            video.evaluate((element) => ({
              currentTime: element instanceof HTMLVideoElement ? element.currentTime : Number.NaN,
              paused: element instanceof HTMLVideoElement ? element.paused : true,
            })),
          { timeout: 3_000, intervals: [25, 50, 100] }
        )
        .toMatchObject({ paused: false });

      const geometry = await player.evaluate((element) => {
        const videoElement = element.querySelector('video');
        const buttonElement = element.querySelector('[data-testid="trim-preview-button"]');
        if (
          !(videoElement instanceof HTMLVideoElement) ||
          !(buttonElement instanceof HTMLElement)
        ) {
          throw new Error('Selection preview player is incomplete');
        }
        const videoRect = videoElement.getBoundingClientRect();
        const buttonRect = buttonElement.getBoundingClientRect();
        const visibleVideoHeight = Math.max(
          0,
          Math.min(videoRect.bottom, innerHeight) - Math.max(videoRect.top, 0)
        );
        return {
          video: {
            top: videoRect.top,
            right: videoRect.right,
            bottom: videoRect.bottom,
            left: videoRect.left,
            height: videoRect.height,
          },
          button: {
            top: buttonRect.top,
            right: buttonRect.right,
            bottom: buttonRect.bottom,
            left: buttonRect.left,
            height: buttonRect.height,
          },
          visibleVideoHeight,
          viewport: { width: innerWidth, height: innerHeight },
          focused: document.activeElement === buttonElement,
        };
      });
      expect(geometry.button.left).toBeGreaterThanOrEqual(geometry.video.left);
      expect(geometry.button.right).toBeLessThanOrEqual(geometry.video.right);
      expect(geometry.button.top).toBeGreaterThanOrEqual(geometry.video.top);
      expect(geometry.button.bottom).toBeLessThanOrEqual(geometry.video.bottom);
      expect(geometry.video.top).toBeGreaterThanOrEqual(-1);
      expect(geometry.video.left).toBeGreaterThanOrEqual(-1);
      expect(geometry.video.bottom).toBeLessThanOrEqual(geometry.viewport.height + 1);
      expect(geometry.video.right).toBeLessThanOrEqual(geometry.viewport.width + 1);
      expect(geometry.visibleVideoHeight).toBeGreaterThanOrEqual(geometry.video.height - 1);
      expect(geometry.focused).toBe(true);

      await page.keyboard.press('Space');
      await expect(previewButton).toHaveAttribute('aria-pressed', 'false');
      await expect
        .poll(() =>
          video.evaluate((element) => (element instanceof HTMLVideoElement ? element.paused : true))
        )
        .toBe(true);
      await expect(previewButton).toBeFocused();

      await page.keyboard.press('Space');
      await expect(previewButton).toHaveAttribute('aria-pressed', 'true');
      await expect
        .poll(
          () =>
            video.evaluate(
              (element) =>
                element instanceof HTMLVideoElement &&
                element.paused &&
                Math.abs(element.currentTime - 0.2) < 0.08
            ),
          { timeout: 5_000, intervals: [25, 50, 100] }
        )
        .toBe(true);
      await expect(previewButton).toHaveAttribute('aria-pressed', 'false');
      await expect(previewButton).toBeFocused();
    });
  }
});
