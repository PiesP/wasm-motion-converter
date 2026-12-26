// SPDX-License-Identifier: MIT
// Copyright (c) 2025-2026 PiesP
//
// i18n E2E tests — verify internationalization behavior end-to-end.
// Covers: language switching, persistence, RTL support, selector interaction,
// full UI translation, and translation chunk loading.

import { expect, test } from '@playwright/test';

// ── Constants ──────────────────────────────────────────────────────

const LOCALE_STORAGE_KEY = 'dropconvert.locale';

// English texts (from en.json)
const EN = {
  subtitle: 'Convert videos to animated GIF or WebP images',
  formatTitle: 'Output Format',
  qualityTitle: 'Quality Preset',
  convert: 'Convert',
  chooseVideo: 'Choose video',
  dropHere: 'Or drop a video file here',
  scaleTitle: 'Output Scale',
} as const;

// Korean texts (from ko.json)
const KO = {
  subtitle: '비디오를 애니메이션 GIF 또는 WebP 이미지로 변환하세요',
  formatTitle: '출력 형식',
  qualityTitle: '품질 프리셋',
  convert: '변환',
  chooseVideo: '동영상 선택',
  dropHere: '또는 여기에 동영상 파일을 끌어다 놓으세요',
  scaleTitle: '출력 크기',
} as const;

const AR_SUBTITLE = 'تحويل الفيديوهات إلى صور GIF أو WebP متحركة';

// ── Helpers ────────────────────────────────────────────────────────

/** Set locale in localStorage and reload the page. */
async function setLocaleAndReload(page: import('@playwright/test').Page, locale: string) {
  await page.evaluate((key) => {
    localStorage.setItem('dropconvert.locale', key);
  }, locale);
  await page.reload();
  await page.waitForLoadState('domcontentloaded');
}

/** Wait for the app to finish loading translations (Loading... spinner gone). */
async function waitForAppReady(page: import('@playwright/test').Page) {
  // Wait for the main app container to be visible
  await expect(page.locator('[data-testid="app"]')).toBeVisible({ timeout: 15_000 });
}

// ══════════════════════════════════════════════════════════════════
// 1. Language switch updates UI text
// ══════════════════════════════════════════════════════════════════

test.describe('i18n: Language switch updates UI text', () => {
  for (const [locale, action] of Object.entries({
    ar: /انقر مع الضغط على Alt.*JSONL/,
    en: /Alt-click for JSONL/,
    es: /haz clic con Alt.*JSONL/,
    ja: /Altキーを押しながらクリック.*JSONL/,
    ko: /Alt 키를 누른 채 클릭.*JSONL/,
    'zh-CN': /按住 Alt 键点击.*JSONL/,
  })) {
    test(`explains the Alt-click log export action in ${locale}`, async ({ page }) => {
      await page.addInitScript(
        (value) => localStorage.setItem('dropconvert.locale', value),
        locale
      );
      await page.goto('/');
      await expect(page.locator('html')).toHaveAttribute('lang', locale);
      await expect(page.getByTestId('export-logs-button')).toHaveAttribute('title', action);
    });
  }

  test('English text is visible by default', async ({ page }) => {
    await page.goto('/');
    await waitForAppReady(page);

    // Verify English subtitle is visible
    await expect(page.getByText(EN.subtitle)).toBeVisible();

    // Verify html lang attribute is 'en'
    const lang = await page.evaluate(() => document.documentElement.lang);
    expect(lang).toBe('en');
  });

  test('switching to Korean via localStorage updates UI text and lang attribute', async ({
    page,
  }) => {
    await page.goto('/');
    await waitForAppReady(page);

    // Switch to Korean
    await setLocaleAndReload(page, 'ko');
    await waitForAppReady(page);

    // Verify Korean subtitle is visible
    await expect(page.getByText(KO.subtitle)).toBeVisible();

    // Verify <html lang="ko">
    const lang = await page.evaluate(() => document.documentElement.lang);
    expect(lang).toBe('ko');
  });
});

// ══════════════════════════════════════════════════════════════════
// 2. Language persistence across reload
// ══════════════════════════════════════════════════════════════════

test.describe('i18n: Language persistence across reload', () => {
  test('Korean persists after page reload', async ({ page }) => {
    // Set locale before first navigation
    await page.goto('/');
    await waitForAppReady(page);
    await setLocaleAndReload(page, 'ko');
    await waitForAppReady(page);

    // Verify Korean is active
    await expect(page.getByText(KO.subtitle)).toBeVisible();

    // Reload again (no localStorage change) — language should persist
    await page.reload();
    await waitForAppReady(page);

    // Still Korean
    await expect(page.getByText(KO.subtitle)).toBeVisible();
    const lang = await page.evaluate(() => document.documentElement.lang);
    expect(lang).toBe('ko');
  });

  test('locale stored in localStorage matches current locale', async ({ page }) => {
    await page.goto('/');
    await waitForAppReady(page);
    await setLocaleAndReload(page, 'ko');
    await waitForAppReady(page);

    const stored = await page.evaluate((key) => localStorage.getItem(key), LOCALE_STORAGE_KEY);
    expect(stored).toBe('ko');
  });
});

// ══════════════════════════════════════════════════════════════════
// 3. RTL support for Arabic
// ══════════════════════════════════════════════════════════════════

test.describe('i18n: RTL support for Arabic', () => {
  test('Arabic locale sets dir="rtl" on html element', async ({ page }) => {
    await page.goto('/');
    await waitForAppReady(page);
    await setLocaleAndReload(page, 'ar');
    await waitForAppReady(page);

    // Verify <html dir="rtl">
    const dir = await page.evaluate(() => document.documentElement.dir);
    expect(dir).toBe('rtl');
  });

  test('Arabic locale sets lang="ar" on html element', async ({ page }) => {
    await page.goto('/');
    await waitForAppReady(page);
    await setLocaleAndReload(page, 'ar');
    await waitForAppReady(page);

    const lang = await page.evaluate(() => document.documentElement.lang);
    expect(lang).toBe('ar');
  });

  test('switching back to English removes RTL', async ({ page }) => {
    await page.goto('/');
    await waitForAppReady(page);
    await setLocaleAndReload(page, 'ar');
    await waitForAppReady(page);

    // Confirm RTL
    const dirAr = await page.evaluate(() => document.documentElement.dir);
    expect(dirAr).toBe('rtl');

    // Switch back to English
    await setLocaleAndReload(page, 'en');
    await waitForAppReady(page);

    const dirEn = await page.evaluate(() => document.documentElement.dir);
    expect(dirEn).toBe('ltr');
  });
});

// ══════════════════════════════════════════════════════════════════
// 4. Language selector interaction
// ══════════════════════════════════════════════════════════════════

test.describe('i18n: Language selector interaction', () => {
  test('language selector is visible on the page', async ({ page }) => {
    await page.goto('/');
    await waitForAppReady(page);
    await expect(page.locator('[data-testid="language-selector"]')).toBeVisible();
  });

  test('switches language in place and restores the selected language after reload', async ({
    page,
  }) => {
    await page.goto('/');
    await waitForAppReady(page);

    const root = page.locator('html');
    const selector = page.getByRole('combobox', { name: 'Select language', exact: true });
    const webp = page.getByRole('radio', { name: 'WebP', exact: true });
    await webp.check();
    let documentNavigations = 0;
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) documentNavigations += 1;
    });

    const automatic = page.getByTestId('language-selector').locator('option[value="auto"]');
    await expect(automatic).toHaveText('Auto');
    await selector.selectOption('ko');
    await expect(automatic).toHaveText('자동');
    await expect(page.getByText(KO.subtitle, { exact: true })).toBeVisible();
    await expect(root).toHaveAttribute('lang', 'ko');
    await expect(root).toHaveAttribute('dir', 'ltr');
    await expect(webp).toBeChecked();
    await expect(webp).toHaveValue('webp');

    await page.getByRole('combobox', { name: '언어 선택', exact: true }).selectOption('ar');
    await expect(page.getByText(AR_SUBTITLE, { exact: true })).toBeVisible();
    await expect(root).toHaveAttribute('lang', 'ar');
    await expect(root).toHaveAttribute('dir', 'rtl');
    await expect(webp).toBeChecked();
    await expect(webp).toHaveValue('webp');
    expect(documentNavigations).toBe(0);

    await page.reload();
    await expect(page.getByText(AR_SUBTITLE, { exact: true })).toBeVisible();
    await expect(root).toHaveAttribute('lang', 'ar');
    await expect(root).toHaveAttribute('dir', 'rtl');
    await expect(page.getByRole('combobox', { name: 'اختر اللغة', exact: true })).toHaveValue('ar');
    await expect(automatic).toHaveText('تلقائي');
  });
});

// ══════════════════════════════════════════════════════════════════
// 5. All UI elements translated
// ══════════════════════════════════════════════════════════════════

test.describe('i18n: All UI elements translated', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await waitForAppReady(page);
    await setLocaleAndReload(page, 'ko');
    await waitForAppReady(page);
    // Wait for translations to finish rendering (avoid error boundary flash)
    await expect(page.getByText(KO.subtitle)).toBeVisible({ timeout: 10_000 });
  });

  test('format group legend is translated', async ({ page }) => {
    // "출력 형식" = Output Format — use toContainText to avoid matching error overlays
    const legend = page.locator('[data-testid="option-group-format"] legend');
    await expect(legend).toContainText(KO.formatTitle);
  });

  test('quality group legend is translated', async ({ page }) => {
    // "품질 프리셋" = Quality Preset
    const legend = page.locator('[data-testid="option-group-quality"] legend');
    await expect(legend).toContainText(KO.qualityTitle);
  });

  test('scale group legend is translated', async ({ page }) => {
    const legend = page.locator('[data-testid="option-group-scale"] legend');
    await expect(legend).toContainText(KO.scaleTitle);
  });

  test('convert button label is translated', async ({ page }) => {
    // When no file is loaded, button shows the selectVideo prompt.
    // Korean: "변환을 시작할 비디오를 선택하세요" (settings.selectVideo)
    const btn = page.locator('[data-testid="convert-button"]');
    await expect(btn).toContainText('변환');
  });

  test('video selection action and drag hint are translated', async ({ page }) => {
    await expect(page.getByRole('button', { name: KO.chooseVideo, exact: true })).toBeVisible();
    await expect(page.getByText(KO.dropHere, { exact: true })).toBeVisible();
  });
});

// ══════════════════════════════════════════════════════════════════
// 6. Error messages in selected language
// ══════════════════════════════════════════════════════════════════

test.describe('i18n: Error messages in selected language', () => {
  test('error display uses Korean when locale is ko', async ({ page }) => {
    await page.goto('/');
    await waitForAppReady(page);
    await setLocaleAndReload(page, 'ko');
    await waitForAppReady(page);

    const fileInput = page.locator('input[type="file"]').first();
    await fileInput.setInputFiles({
      name: 'invalid.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('not a video'),
    });

    const errorDisplay = page.getByTestId('error-display');
    await expect(errorDisplay).toBeVisible();
    await expect(
      errorDisplay.getByRole('heading', { name: '변환 실패', exact: true })
    ).toBeVisible();
    await errorDisplay.getByText('기술 세부 정보', { exact: true }).click();
    await expect(
      errorDisplay.getByText(
        '지원되지 않는 형식입니다. 일반적인 비디오 형식(MP4, MOV, WebM, MKV, AVI) 또는 비디오 확장자를 가진 파일을 선택하세요.',
        { exact: true }
      )
    ).toBeVisible();
    const dismiss = errorDisplay.getByRole('button', { name: '오류 메시지 닫기', exact: true });
    await dismiss.click();
    await expect(errorDisplay).toBeHidden();
  });
});

// ══════════════════════════════════════════════════════════════════
// 7. Translation chunks are loaded
// ══════════════════════════════════════════════════════════════════

test.describe('i18n: Translation chunk loading', () => {
  test.use({ locale: 'en-US' });

  test('Korean translation chunk loads without errors', async ({ page }) => {
    const consoleErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error' || msg.type() === 'warning') {
        consoleErrors.push(msg.text());
      }
    });

    await page.goto('/');
    await waitForAppReady(page);
    await setLocaleAndReload(page, 'ko');
    await waitForAppReady(page);

    // Verify Korean text actually rendered (proves chunk loaded)
    await expect(page.getByText(KO.subtitle)).toBeVisible();

    // No i18n-related errors in console
    const i18nErrors = consoleErrors.filter(
      (e) => e.includes('i18n') || e.includes('Failed to load translations')
    );
    expect(i18nErrors).toEqual([]);
  });

  test('uses the displayed language after a failed Arabic load and retries the saved choice on reload', async ({
    page,
  }) => {
    const chunk = /\/i18n\/ar\.json(?:\?.*)?$/;
    await page.route(chunk, (route) => route.abort('failed'), { times: 1 });
    await page.goto('/');
    await waitForAppReady(page);
    const selector = page.getByTestId('language-selector');
    const webp = page.getByRole('radio', { name: 'WebP', exact: true });
    const html = page.locator('html');
    await webp.check();
    await selector.selectOption('ko');
    await expect(page.getByText(KO.subtitle, { exact: true })).toBeVisible();
    await selector.selectOption('ar');
    await expect(page.getByText(EN.subtitle, { exact: true })).toBeVisible();
    await expect(selector).toHaveAccessibleName('Select language');
    await expect(selector).toHaveValue('ar');
    await expect(html).toHaveAttribute('lang', 'en');
    await expect(html).toHaveAttribute('dir', 'ltr');
    await expect(webp).toBeChecked();
    expect(await page.evaluate((key) => localStorage.getItem(key), LOCALE_STORAGE_KEY)).toBe('ar');

    await page.reload();
    await expect(page.getByText(AR_SUBTITLE, { exact: true })).toBeVisible();
    await expect(selector).toHaveAccessibleName('اختر اللغة');
    await expect(selector).toHaveValue('ar');
    await expect(html).toHaveAttribute('lang', 'ar');
    await expect(html).toHaveAttribute('dir', 'rtl');
  });

  test('uses browser English for an unsupported saved locale', async ({ page }) => {
    // Navigate first so localStorage is accessible
    await page.goto('/');
    await waitForAppReady(page);

    // An invalid stored value delegates to browser detection.
    await page.evaluate((key) => {
      localStorage.setItem(key, 'xx');
    }, LOCALE_STORAGE_KEY);
    await page.reload();
    await waitForAppReady(page);

    // Should render English (fallback) text
    await expect(page.getByText(EN.subtitle)).toBeVisible();
  });
});
