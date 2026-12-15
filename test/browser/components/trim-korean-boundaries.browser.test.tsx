// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import TrimSelector from '@components/TrimSelector';
import { LocaleProvider } from '@hooks/use-locale';
import { render } from 'solid-js/web';
import { expect, it, vi } from 'vite-plus/test';

it('explains exclusive trim endpoints and accepts the full duration in Korean', async () => {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const onChange = vi.fn();
  const previousLang = document.documentElement.lang;
  const previousDir = document.documentElement.dir;
  const dispose = render(
    () => (
      <LocaleProvider initialLocale="ko">
        <TrimSelector duration={10} trimStart={2} trimEnd={8} onChange={onChange} />
      </LocaleProvider>
    ),
    container
  );

  try {
    await vi.waitFor(() => expect(container.querySelector('#trim-start-input')).not.toBeNull());
    const start = container.querySelector<HTMLInputElement>('#trim-start-input')!;
    const end = container.querySelector<HTMLInputElement>('#trim-end-input')!;
    const enter = (input: HTMLInputElement, value: string) => {
      input.focus();
      input.value = value;
      input.dispatchEvent(new InputEvent('input', { bubbles: true }));
      input.blur();
    };

    enter(start, '8.0');
    expect(start.getAttribute('aria-invalid')).toBe('true');
    expect(container.querySelector('#trim-start-error')?.textContent).toBe(
      '0:08.0보다 이른 시작 시간을 입력하세요.'
    );

    enter(end, '2.0');
    expect(end.getAttribute('aria-invalid')).toBe('true');
    expect(container.querySelector('#trim-end-error')?.textContent).toBe(
      '0:02.0보다 늦고 0:10.0 이내인 끝 시간을 입력하세요.'
    );
    expect(onChange).not.toHaveBeenCalled();

    enter(end, '10.0');
    expect(end.getAttribute('aria-invalid')).toBeNull();
    expect(onChange).toHaveBeenCalledExactlyOnceWith(2, 0);
  } finally {
    dispose();
    container.remove();
    document.documentElement.lang = previousLang;
    document.documentElement.dir = previousDir;
  }
});
