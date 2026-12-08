// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import TabGifResult from '@components/TabGifResult';
import { useTabGifResult } from '@hooks/use-tab-gif-result';
import {
  dismissConfirmation,
  getConfirmationState,
  showConfirmation,
} from '@stores/confirmation-store';
import type { TFunction } from '@t/i18n-types';
import { render } from 'solid-js/web';
import { afterEach, expect, it, vi } from 'vite-plus/test';

const store = vi.hoisted(() => ({
  convert: vi.fn(async () => ({
    operation: 'op',
    generation: 'generation',
    revision: 2,
    phase: 'ready',
    bytes: 3,
    chunks: 1,
  })),
  prepareDownload: vi.fn<() => Promise<Blob>>(),
  expire: vi.fn(),
}));
vi.mock('@services/gif-document-result', () => ({ createGifDocumentResult: () => store }));
vi.mock('@hooks/use-locale', () => ({
  useLocale: () => ({ locale: () => 'en', t: ((key: string) => key) as TFunction }),
}));

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dismissConfirmation();
  document.body.replaceChildren();
});

async function mountResult() {
  const preparation = Promise.withResolvers<Blob>();
  store.prepareDownload.mockReturnValueOnce(preparation.promise);
  const container = document.createElement('div');
  document.body.append(container);
  let result!: ReturnType<typeof useTabGifResult>;
  dispose = render(() => {
    result = useTabGifResult((key) => key);
    return <TabGifResult result={result} />;
  }, container);
  await result.convert(
    new File([], 'sample.webm'),
    { codec: 'vp8', codedWidth: 12, codedHeight: 12 },
    {
      format: 'gif',
      quality: 'high',
      fps: 20,
      scale: 1,
      trimStart: 0,
      trimEnd: 0,
      maxFrames: 100,
      maxOutputBytes: 1024,
    },
    () => {}
  );
  return {
    result,
    preparation,
    save: container.querySelector<HTMLButtonElement>('[data-testid="tab-gif-save"]')!,
  };
}

it.each([false, true])(
  'focuses the enabled save action unless the user moved focus (%s)',
  async (moveFocus) => {
    const { save, preparation } = await mountResult();
    const other = document.createElement('button');
    document.body.append(other);
    expect(save.disabled).toBe(true);
    if (moveFocus) other.focus();
    preparation.resolve(new Blob(['GIF']));
    await vi.waitFor(() => expect(save.disabled).toBe(false));
    expect(document.activeElement).toBe(moveFocus ? other : save);
  }
);

it.each([false, true])(
  'expires only the result-owned deletion confirmation (%s)',
  async (replace) => {
    const { result, save, preparation } = await mountResult();
    preparation.resolve(new Blob(['GIF']));
    await vi.waitFor(() => expect(save.disabled).toBe(false));
    result.confirmDelete();
    expect(getConfirmationState().isVisible).toBe(true);
    if (replace)
      showConfirmation(
        [{ severity: 'warning', message: 'unrelated', requiresConfirmation: true }],
        vi.fn(),
        vi.fn()
      );
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    expect(result.job()).toBeUndefined();
    expect(getConfirmationState().isVisible).toBe(replace);
  }
);
