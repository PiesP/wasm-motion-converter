// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import {
  setAppState,
  setConversionProgress,
  setConversionStatusMessage,
} from '@stores/conversion-store';
import type { AppState } from '@t/app-types';
import type { TFunction } from '@t/i18n-types';
import { render } from 'solid-js/web';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('@hooks/use-locale', () => ({
  useLocale: () => ({
    isRTL: () => false,
    locale: () => 'en',
    localeInfo: () => ({ code: 'en', name: 'English', englishName: 'English', dir: 'ltr' }),
    setLocale: vi.fn(),
    settingLocale: () => 'en',
    supportedLocales: [],
    t: (key: string) => `translated:${key}`,
  }),
}));

vi.mock('@hooks/use-network-state', () => ({
  networkState: () => ({ online: true, effectiveType: 'unknown', saveData: false }),
  useNetworkState: vi.fn(),
}));

vi.mock('@hooks/use-conversion-handlers', () => ({
  useConversionHandlers: () => ({
    handleCancelAnalysis: vi.fn(),
    handleCancelConversion: vi.fn(),
    handleConvert: vi.fn(),
    handleDismissError: vi.fn(),
    handleFileSelected: vi.fn(),
    handleReset: vi.fn(),
    handleRetry: vi.fn(),
    isBusyPreviewSuppressed: () => false,
  }),
}));

describe('App state announcement', () => {
  afterEach(() => {
    setAppState('idle');
    setConversionProgress(0);
    setConversionStatusMessage('');
    document.body.innerHTML = '';
  });

  it('renders translated state text in the polite live region', async () => {
    setAppState('analyzing');
    const { default: App } = await import('@/App');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const dispose = render(() => App({}), container);

    await vi.waitFor(() => {
      const liveRegion = document.getElementById('app-state');
      expect(liveRegion?.getAttribute('role')).toBe('status');
      expect(liveRegion?.getAttribute('aria-live')).toBe('polite');
      expect(liveRegion?.textContent).toBe('translated:progress.analyzing');
      expect(liveRegion?.textContent).not.toBe('analyzing');
    });

    dispose();
    expect(document.getElementById('app-state')).toBeNull();
  });

  it('owns one live region across unmount and remount', async () => {
    const { default: App } = await import('@/App');
    const firstContainer = document.createElement('div');
    document.body.appendChild(firstContainer);
    const disposeFirst = render(() => App({}), firstContainer);

    await vi.waitFor(() => {
      expect(document.querySelectorAll('#app-state')).toHaveLength(1);
    });
    const firstLiveRegion = document.getElementById('app-state');

    disposeFirst();
    expect(firstLiveRegion?.isConnected).toBe(false);

    const secondContainer = document.createElement('div');
    document.body.appendChild(secondContainer);
    const disposeSecond = render(() => App({}), secondContainer);

    await vi.waitFor(() => {
      expect(document.querySelectorAll('#app-state')).toHaveLength(1);
    });
    expect(document.getElementById('app-state')).not.toBe(firstLiveRegion);

    setAppState('done');
    await vi.waitFor(() => {
      expect(document.getElementById('app-state')?.textContent).toBe(
        'translated:result.convertedAnimation'
      );
    });
    expect(firstLiveRegion?.textContent).not.toBe('translated:result.convertedAnimation');

    disposeSecond();
  });

  it('maps every app state to an existing localized status label', async () => {
    const appModule = await import('@/App');
    const getAppStateAnnouncement = (
      appModule as unknown as {
        getAppStateAnnouncement?: (state: AppState, t: TFunction) => string;
      }
    ).getAppStateAnnouncement;
    const t = ((key: string) => `translated:${key}`) as TFunction;

    expect(getAppStateAnnouncement).toBeTypeOf('function');
    expect(
      (['idle', 'analyzing', 'converting', 'cancelling', 'done', 'error'] as const).map((state) =>
        getAppStateAnnouncement?.(state, t)
      )
    ).toEqual([
      'translated:settings.selectVideo',
      'translated:progress.analyzing',
      'translated:progress.converting',
      'translated:progress.cancelling',
      'translated:result.convertedAnimation',
      'translated:error.conversionFailed',
    ]);
  });

  it('keeps the same progress card and value while cancellation settles', async () => {
    setConversionProgress(47);
    setConversionStatusMessage('Encoding frame 47');
    setAppState('converting');
    const { default: App } = await import('@/App');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const dispose = render(() => App({}), container);

    await vi.waitFor(() => {
      expect(
        container.querySelector('[data-testid="dropzone"] [data-progress="47"]')
      ).not.toBeNull();
    });
    const progressCard = container.querySelector('[data-testid="dropzone"]');
    const progressBar = container.querySelector('[data-testid="dropzone"] [role="progressbar"]');
    const settingsCancelButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="stop-conversion-button"]'
    );
    const dropzoneCancelButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="dropzone-cancel-button"]'
    );
    expect(settingsCancelButton).not.toBeNull();
    expect(dropzoneCancelButton).not.toBeNull();

    setAppState('cancelling');

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="dropzone"]')).toBe(progressCard);
      expect(container.querySelector('[data-testid="dropzone"] [role="progressbar"]')).toBe(
        progressBar
      );
      expect(
        container.querySelector('[data-testid="dropzone"] [data-progress="47"]')
      ).not.toBeNull();
      expect(progressCard?.textContent).toContain('translated:progress.cancelling');
      expect(container.querySelector('[data-testid="conversion-progress"]')).toBeNull();
      expect(container.querySelectorAll('[role="progressbar"]')).toHaveLength(1);
      expect(container.querySelector('[data-progress="0"]')).toBeNull();
      expect(container.querySelector('[data-testid="stop-conversion-button"]')).toBe(
        settingsCancelButton
      );
      expect(settingsCancelButton?.disabled).toBe(true);
      expect(settingsCancelButton?.getAttribute('aria-label')).toBe(
        'translated:progress.cancelling'
      );
      expect(settingsCancelButton?.textContent).toContain('translated:progress.cancelling');
      const currentDropzoneCancelButton = container.querySelector<HTMLButtonElement>(
        '[data-testid="dropzone-cancel-button"]'
      );
      expect(currentDropzoneCancelButton?.disabled).toBe(true);
      expect(currentDropzoneCancelButton?.getAttribute('aria-label')).toBe(
        'translated:progress.cancelling'
      );
      expect(progressCard?.getAttribute('aria-busy')).toBe('true');
    });

    dispose();
  });

  it('shows unknown analysis without conversion phases and names its cancel action correctly', async () => {
    setAppState('analyzing');
    const { default: App } = await import('@/App');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const dispose = render(() => App({}), container);
    const dropzone = container.querySelector('[data-testid="dropzone"]');
    const progress = dropzone?.querySelector('[role="progressbar"]');
    const cancel = container.querySelector<HTMLButtonElement>(
      '[data-testid="dropzone-cancel-button"]'
    );
    expect(dropzone?.getAttribute('aria-busy')).toBe('true');
    expect(progress?.hasAttribute('aria-valuenow')).toBe(false);
    expect(dropzone?.textContent).not.toContain('0%');
    expect(dropzone?.textContent).not.toContain('translated:progress.demux');
    expect(cancel?.getAttribute('aria-label')).toBe('translated:dropzone.cancelAnalysis');
    expect(cancel?.getAttribute('title')).toBe('translated:dropzone.cancelAnalysis');
    dispose();
  });

  it('keeps analysis indeterminate and free of conversion controls until cancellation cleanup finishes', async () => {
    setAppState('analyzing');
    const { default: App } = await import('@/App');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const dispose = render(() => App({}), container);
    const cancel = container.querySelector<HTMLButtonElement>(
      '[data-testid="dropzone-cancel-button"]'
    );
    expect(cancel?.getAttribute('aria-label')).toBe('translated:dropzone.cancelAnalysis');

    cancel?.click();
    // The mocked handler leaves metadata cleanup pending after the user's intent.
    setAppState('cancelling');

    await vi.waitFor(() => {
      const dropzone = container.querySelector('[data-testid="dropzone"]');
      const progress = dropzone?.querySelector('[role="progressbar"]');
      const pendingCancel = container.querySelector<HTMLButtonElement>(
        '[data-testid="dropzone-cancel-button"]'
      );
      expect(dropzone?.getAttribute('aria-busy')).toBe('true');
      expect(progress?.hasAttribute('aria-valuenow')).toBe(false);
      expect(progress?.hasAttribute('data-progress')).toBe(false);
      expect(dropzone?.textContent).toContain('translated:progress.cancelling');
      expect(dropzone?.textContent).not.toContain('0%');
      for (const phase of ['demux', 'decode', 'encode', 'final'] as const) {
        expect(dropzone?.textContent).not.toContain(`translated:progress.${phase}`);
      }
      expect(dropzone?.querySelector('[data-testid="progress-diagnostics"]')).toBeNull();
      expect(pendingCancel?.disabled).toBe(true);
      expect(container.querySelector('[data-testid="stop-conversion-button"]')).toBeNull();
      expect(
        container.querySelector<HTMLButtonElement>('[data-testid="convert-button"]')?.disabled
      ).toBe(true);
    });

    setAppState('idle');
    await vi.waitFor(() => {
      expect(container.querySelector('[role="progressbar"]')).toBeNull();
      expect(container.querySelector('[data-testid="stop-conversion-button"]')).toBeNull();
      expect(container.querySelector('[data-testid="choose-file-button"]')).not.toBeNull();
    });
    dispose();
  });

  it('keeps a 100% conversion busy through finalization and cancellation cleanup', async () => {
    setConversionProgress(100);
    setConversionStatusMessage('Finalizing output');
    setAppState('converting');
    const { default: App } = await import('@/App');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const dispose = render(() => App({}), container);

    const dropzone = container.querySelector('[data-testid="dropzone"]');
    const progress = dropzone?.querySelector('[role="progressbar"]');
    const stop = container.querySelector<HTMLButtonElement>(
      '[data-testid="stop-conversion-button"]'
    );
    expect(progress?.getAttribute('aria-valuenow')).toBe('100');
    expect(dropzone?.getAttribute('aria-busy')).toBe('true');
    expect(stop?.disabled).toBe(false);
    expect(container.querySelector('[data-testid="result-section"]')).toBeNull();

    stop?.click();
    // The mocked handler leaves conversion finalization cleanup pending.
    setAppState('cancelling');
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="dropzone"]')).toBe(dropzone);
      expect(dropzone?.querySelector('[role="progressbar"]')).toBe(progress);
      expect(progress?.getAttribute('aria-valuenow')).toBe('100');
      expect(dropzone?.getAttribute('aria-busy')).toBe('true');
      expect(stop?.disabled).toBe(true);
      expect(container.querySelector('[data-testid="result-section"]')).toBeNull();
    });

    setAppState('idle');
    await vi.waitFor(() => {
      expect(container.querySelector('[role="progressbar"]')).toBeNull();
      expect(container.querySelector('[data-testid="result-section"]')).toBeNull();
    });
    dispose();
  });
});
