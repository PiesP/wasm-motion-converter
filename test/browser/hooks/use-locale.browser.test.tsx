// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { LocaleProvider, localeLoaders, useLocale } from '@hooks/use-locale';
import arTranslations from '@i18n/ar.json';
import enTranslations from '@i18n/en.json';
import type { SettingLocale } from '@t/i18n-types';
import { render } from 'solid-js/web';
import { afterEach, expect, it, vi } from 'vite-plus/test';

const savedLang = document.documentElement.lang;
const savedDir = document.documentElement.dir;

let dispose: (() => void) | undefined;
let setLanguage: ((setting: SettingLocale) => void) | undefined;

function Probe() {
  const { locale, settingLocale, setLocale, localeInfo, isRTL, t } = useLocale();
  setLanguage = setLocale;
  return (
    <div data-testid="locale-probe" data-language={localeInfo().code} data-rtl={isRTL()}>
      <span data-testid="resolved">{locale()}</span>
      <span data-testid="setting">{settingLocale()}</span>
      <span data-testid="subtitle">{t('app.subtitle')}</span>
    </div>
  );
}

function mount(): void {
  const container = document.createElement('div');
  document.body.appendChild(container);
  dispose = render(
    () => (
      <LocaleProvider>
        <Probe />
      </LocaleProvider>
    ),
    container
  );
}

async function ready(): Promise<void> {
  await vi.waitFor(() =>
    expect(document.querySelector('[data-testid="locale-probe"]')).not.toBeNull()
  );
}

afterEach(() => {
  dispose?.();
  dispose = undefined;
  setLanguage = undefined;
  document.body.innerHTML = '';
  document.documentElement.lang = savedLang;
  document.documentElement.dir = savedDir;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it('restores a saved concrete language and preserves auto as a separate setting', async () => {
  localStorage.setItem('dropconvert.locale', 'ar');
  mount();
  await ready();
  expect(document.querySelector('[data-testid="resolved"]')?.textContent).toBe('ar');
  expect(document.querySelector('[data-testid="setting"]')?.textContent).toBe('ar');
  expect(document.documentElement.dir).toBe('rtl');

  vi.stubGlobal('navigator', { languages: ['en-US'], language: 'en-US' });
  setLanguage?.('auto');
  await vi.waitFor(() =>
    expect(document.querySelector('[data-testid="resolved"]')?.textContent).toBe('en')
  );
  expect(document.querySelector('[data-testid="setting"]')?.textContent).toBe('auto');
  expect(localStorage.getItem('dropconvert.locale')).toBe('auto');
});

it('survives unavailable storage when detecting and saving a language', async () => {
  vi.stubGlobal('navigator', { languages: ['ar-EG'], language: 'ar-EG' });
  vi.stubGlobal('localStorage', {
    getItem: () => {
      throw new Error('unavailable');
    },
    setItem: () => {
      throw new Error('unavailable');
    },
  });
  mount();
  await ready();
  expect(document.querySelector('[data-testid="resolved"]')?.textContent).toBe('ar');
  expect(document.querySelector('[data-testid="setting"]')?.textContent).toBe('auto');
  setLanguage?.('en');
  await vi.waitFor(() =>
    expect(document.querySelector('[data-testid="resolved"]')?.textContent).toBe('en')
  );
});

function expectRendered(code: 'en' | 'ar'): void {
  const rtl = code === 'ar';
  const probe = document.querySelector<HTMLElement>('[data-testid="locale-probe"]');
  expect(probe?.querySelector('[data-testid="subtitle"]')?.textContent).toBe(
    (rtl ? arTranslations : enTranslations)['app.subtitle']
  );
  expect(probe?.dataset.language).toBe(code);
  expect(probe?.dataset.rtl).toBe(String(rtl));
  expect(document.documentElement.lang).toBe(code);
  expect(document.documentElement.dir).toBe(rtl ? 'rtl' : 'ltr');
}

it('keeps the newer language after a delayed older load and falls back after a failed load', async () => {
  const koModule = await localeLoaders.ko();
  const korean = Promise.withResolvers<typeof koModule>();
  const koLoader = vi.spyOn(localeLoaders, 'ko').mockReturnValue(korean.promise);
  const jaLoader = vi
    .spyOn(localeLoaders, 'ja')
    .mockRejectedValue(new Error('simulated translation load failure'));
  localStorage.setItem('dropconvert.locale', 'en');
  mount();
  await ready();
  setLanguage?.('ko');
  await vi.waitFor(() => expect(koLoader).toHaveBeenCalledOnce());
  expectRendered('en');
  setLanguage?.('en');
  korean.resolve(koModule);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expectRendered('en');
  expect(document.querySelector('[data-testid="resolved"]')?.textContent).toBe('en');

  setLanguage?.('ar');
  await vi.waitFor(() => expectRendered('ar'));
  setLanguage?.('ja');
  await vi.waitFor(() =>
    expect(document.querySelector('[data-testid="resolved"]')?.textContent).toBe('ja')
  );
  await vi.waitFor(() => expectRendered('en'));
  expect(jaLoader).toHaveBeenCalledOnce();
  expect(localStorage.getItem('dropconvert.locale')).toBe('ja');
  expect(document.querySelector('[data-testid="setting"]')?.textContent).toBe('ja');
});

it('ignores a late failure after a newer right-to-left language has loaded', async () => {
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof localeLoaders.ja>>>();
  const loader = vi.spyOn(localeLoaders, 'ja').mockReturnValue(pending.promise);
  localStorage.setItem('dropconvert.locale', 'en');
  mount();
  await ready();
  setLanguage?.('ja');
  await vi.waitFor(() => expect(loader).toHaveBeenCalledOnce());
  setLanguage?.('ar');
  await vi.waitFor(() => expectRendered('ar'));
  pending.reject(new Error('late translation failure'));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expectRendered('ar');
  expect(localStorage.getItem('dropconvert.locale')).toBe('ar');
});

it('keeps the English loading state while the first bundle is pending or unavailable', async () => {
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof localeLoaders.es>>>();
  const loader = vi.spyOn(localeLoaders, 'es').mockReturnValue(pending.promise);
  localStorage.setItem('dropconvert.locale', 'es');
  mount();
  await vi.waitFor(() => expect(loader).toHaveBeenCalledOnce());
  expect(document.body.textContent).toContain('Loading...');
  expect(document.documentElement.lang).toBe('en');
  expect(document.documentElement.dir).toBe('ltr');
  pending.reject(new Error('missing initial translation'));
  await ready();
  expectRendered('en');
  expect(document.querySelector('[data-testid="resolved"]')?.textContent).toBe('es');
  expect(localStorage.getItem('dropconvert.locale')).toBe('es');
});

it('does not commit a pending load after the original provider unmounts', async () => {
  const chinese = await localeLoaders['zh-CN']();
  const pending = Promise.withResolvers<typeof chinese>();
  const loader = vi.spyOn(localeLoaders, 'zh-CN').mockReturnValue(pending.promise);
  localStorage.setItem('dropconvert.locale', 'zh-CN');
  mount();
  await vi.waitFor(() => expect(loader).toHaveBeenCalledOnce());
  dispose?.();
  localStorage.setItem('dropconvert.locale', 'ar');
  mount();
  await ready();
  expectRendered('ar');
  pending.resolve(chinese);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expectRendered('ar');
});
