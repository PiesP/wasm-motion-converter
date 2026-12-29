// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import * as TrimSelectorModule from '@components/TrimSelector';
import type { TFunction } from '@t/i18n-types';
import { createSignal } from 'solid-js';
import { render } from 'solid-js/web';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

const translateTrimSummary = ((key: string, params?: Record<string, string | number>) => {
  if (key === 'trim.summary') {
    return `${params?.duration} ث (${params?.percent}) · نحو ${params?.frames} إطارًا`;
  }
  return key;
}) as TFunction;

vi.mock('@hooks/use-locale', () => ({
  useLocale: () => ({
    locale: () => 'ar',
    t: translateTrimSummary,
  }),
}));

const TrimSelector = TrimSelectorModule.default;

const expectedArabicSummary = (): string => {
  const duration = new Intl.NumberFormat('ar', {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  }).format(75);
  const percent = new Intl.NumberFormat('ar', {
    style: 'percent',
    maximumFractionDigits: 0,
  }).format(0.75);
  const frames = new Intl.NumberFormat('ar').format(1500);
  return `${duration} ث (${percent}) · نحو ${frames} إطارًا`;
};

describe('TrimSelector localized summary', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('restores the prior cursor and releases capture when disabled or unmounted mid-drag', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const [disabled, setDisabled] = createSignal(false);
    const dispose = render(
      () => (
        <TrimSelector
          duration={10}
          trimStart={2}
          trimEnd={8}
          disabled={disabled()}
          onChange={() => {}}
        />
      ),
      container
    );
    const handle = container.querySelector<HTMLButtonElement>('[data-testid="trim-start-handle"]')!;
    const capture = vi.spyOn(handle, 'setPointerCapture').mockImplementation(() => {});
    const hasCapture = vi.spyOn(handle, 'hasPointerCapture').mockReturnValue(true);
    const release = vi.spyOn(handle, 'releasePointerCapture').mockImplementation(() => {});
    document.body.style.cursor = 'crosshair';

    handle.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 7 }));
    expect(capture).toHaveBeenCalledWith(7);
    expect(document.body.style.cursor).toBe('ew-resize');
    setDisabled(true);
    await Promise.resolve();
    expect(hasCapture).toHaveBeenCalledWith(7);
    expect(release).toHaveBeenCalledWith(7);
    expect(document.body.style.cursor).toBe('crosshair');

    setDisabled(false);
    await Promise.resolve();
    handle.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 8 }));
    expect(document.body.style.cursor).toBe('ew-resize');
    dispose();
    expect(release).toHaveBeenCalledWith(8);
    expect(document.body.style.cursor).toBe('crosshair');
    document.body.style.cursor = '';
  });

  it('renders Intl-formatted duration, percentage, and frame units', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    render(
      () => (
        <TrimSelector
          duration={100}
          trimStart={25}
          trimEnd={0}
          estimatedFps={20}
          onChange={() => {}}
        />
      ),
      container
    );

    expect(container.querySelector('[data-testid="trim-summary"]')?.textContent).toBe(
      expectedArabicSummary()
    );
  });

  it('exposes the pure formatter used by the component', () => {
    const formatTrimSummary = (
      TrimSelectorModule as unknown as {
        formatTrimSummary?: (
          durationSeconds: number,
          totalDurationSeconds: number,
          frameCount: number,
          locale: string,
          t: TFunction
        ) => string;
      }
    ).formatTrimSummary;

    expect(formatTrimSummary).toBeTypeOf('function');
    expect(formatTrimSummary?.(75, 100, 1500, 'ar', translateTrimSummary)).toBe(
      expectedArabicSummary()
    );
  });

  it('renders precise time fields and dependent slider constraints', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    render(
      () => (
        <TrimSelector
          duration={10}
          trimStart={2}
          trimEnd={8}
          estimatedFps={20}
          onChange={() => {}}
        />
      ),
      container
    );

    const startHandle = container.querySelector('[data-testid="trim-start-handle"]');
    const endHandle = container.querySelector('[data-testid="trim-end-handle"]');
    const timeline = container.querySelector<HTMLInputElement>(
      '[data-testid="trim-timeline"] input[type="range"]'
    );

    expect(container.querySelector<HTMLInputElement>('#trim-start-input')?.value).toBe('0:02.0');
    expect(container.querySelector<HTMLInputElement>('#trim-end-input')?.value).toBe('0:08.0');
    expect(startHandle?.getAttribute('aria-valuemax')).toBe('7.9');
    expect(endHandle?.getAttribute('aria-valuemin')).toBe('2.1');
    expect(timeline?.max).toBe('10');
  });

  it('uses hours in precise time fields for long videos', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    render(
      () => <TrimSelector duration={3661.2} trimStart={0} trimEnd={0} onChange={() => {}} />,
      container
    );

    expect(container.querySelector<HTMLInputElement>('#trim-end-input')?.value).toBe('1:01:01.2');
  });

  it('preserves an untouched fractional full-duration end through focus and submission', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const onChange = vi.fn();
    let prepare: (() => boolean) | undefined;
    const dispose = render(
      () => (
        <TrimSelector
          duration={9.96}
          trimStart={0}
          trimEnd={0}
          onChange={onChange}
          onRegisterSubmission={(callback) => {
            prepare = callback;
            return () => {};
          }}
        />
      ),
      container
    );
    const end = container.querySelector<HTMLInputElement>('#trim-end-input')!;
    expect(end.value).toBe('0:09.96');
    end.focus();
    end.blur();
    expect(end.getAttribute('aria-invalid')).toBeNull();
    expect(prepare?.()).toBe(true);
    expect(onChange).not.toHaveBeenCalled();

    end.focus();
    end.value = '0:10.0';
    end.dispatchEvent(new InputEvent('input', { bubbles: true }));
    expect(prepare?.()).toBe(false);
    expect(end.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(end);
    expect(onChange).not.toHaveBeenCalled();
    dispose();
  });

  it('does not round untouched fractional non-full boundaries on submission', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const onChange = vi.fn();
    let prepare: (() => boolean) | undefined;
    const dispose = render(
      () => (
        <TrimSelector
          duration={9.96}
          trimStart={2.04}
          trimEnd={8.96}
          onChange={onChange}
          onRegisterSubmission={(callback) => {
            prepare = callback;
            return () => {};
          }}
        />
      ),
      container
    );
    const start = container.querySelector<HTMLInputElement>('#trim-start-input')!;
    const end = container.querySelector<HTMLInputElement>('#trim-end-input')!;
    expect(start.value).toBe('0:02.04');
    expect(end.value).toBe('0:08.96');
    start.focus();
    start.blur();
    end.focus();
    end.blur();
    expect(prepare?.()).toBe(true);
    expect(onChange).not.toHaveBeenCalled();
    dispose();
  });

  it('steps between source timestamps, allows a single frame, and seeks inside its end', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const [range, setRange] = createSignal<[number, number]>([8.258266, 8.2916]);
    const onSeek = vi.fn();
    const stepFrame = vi.fn().mockResolvedValue(8.274933);
    const dispose = render(
      () => (
        <TrimSelector
          duration={10}
          trimStart={range()[0]}
          trimEnd={range()[1]}
          onChange={(start, end) => setRange([start, end])}
          onSeek={onSeek}
          stepFrame={stepFrame}
        />
      ),
      container
    );
    try {
      const end = container.querySelector<HTMLInputElement>('#trim-end-input')!;
      const step = container.querySelector<HTMLButtonElement>(
        '[data-testid="trim-end-frame-previous"]'
      )!;
      end.focus();
      end.value = 'invalid';
      end.dispatchEvent(new InputEvent('input', { bubbles: true }));
      step.click();
      expect(stepFrame).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(end);
      end.value = '8.2916';
      end.dispatchEvent(new InputEvent('input', { bubbles: true }));
      step.click();
      await vi.waitFor(() => expect(end.value).toBe('0:08.274933'));
      expect(range()).toEqual([8.258266, 8.274933]);
      expect(onSeek).toHaveBeenLastCalledWith(8.274932);
      expect(stepFrame).toHaveBeenCalledWith('end', -1, expect.any(AbortSignal));
    } finally {
      dispose();
      container.remove();
    }
  });

  it('aborts a step on a new draft and ignores its late result', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    let resolveStep!: (value: number) => void;
    let stepSignal: AbortSignal | undefined;
    const onChange = vi.fn();
    const dispose = render(
      () => (
        <TrimSelector
          duration={10}
          trimStart={2}
          trimEnd={8}
          onChange={onChange}
          stepFrame={(_boundary, _direction, signal) => {
            stepSignal = signal;
            return new Promise<number>((resolve) => {
              resolveStep = resolve;
            });
          }}
        />
      ),
      container
    );
    try {
      const step = container.querySelector<HTMLButtonElement>(
        '[data-testid="trim-start-frame-next"]'
      )!;
      step.click();
      expect(stepSignal?.aborted).toBe(false);
      const start = container.querySelector<HTMLInputElement>('#trim-start-input')!;
      start.focus();
      start.value = '2.031';
      start.dispatchEvent(new InputEvent('input', { bubbles: true }));
      expect(stepSignal?.aborted).toBe(true);
      resolveStep(2.016667);
      await Promise.resolve();
      expect(start.value).toBe('2.031');
      expect(onChange).not.toHaveBeenCalled();
    } finally {
      dispose();
      container.remove();
    }
  });

  it('supports standard slider keys and seeks to the adjusted boundary', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const onChange = vi.fn();
    const onSeek = vi.fn();
    render(
      () => (
        <TrimSelector duration={10} trimStart={2} trimEnd={8} onChange={onChange} onSeek={onSeek} />
      ),
      container
    );

    container
      .querySelector('[data-testid="trim-start-handle"]')
      ?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));

    expect(onChange).toHaveBeenCalledWith(0, 8);
    expect(onSeek).toHaveBeenCalledWith(0);
  });

  it.each(['9.0', '2oops', '0:02oops', '2,5'])(
    'preserves invalid text %j without changing the selected range',
    (invalidText) => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const onChange = vi.fn();
      render(
        () => <TrimSelector duration={10} trimStart={2} trimEnd={8} onChange={onChange} />,
        container
      );

      const input = container.querySelector<HTMLInputElement>('#trim-start-input')!;
      input.focus();
      input.value = invalidText;
      input.dispatchEvent(new InputEvent('input', { bubbles: true }));
      input.blur();

      expect(input.value).toBe(invalidText);
      expect(input.getAttribute('aria-invalid')).toBe('true');
      expect(container.querySelector('#trim-start-error')).not.toBeNull();

      const endInput = container.querySelector<HTMLInputElement>('#trim-end-input')!;
      endInput.focus();
      endInput.value = '1.0';
      endInput.dispatchEvent(new InputEvent('input', { bubbles: true }));
      endInput.blur();

      expect(endInput.value).toBe('1.0');
      expect(endInput.getAttribute('aria-invalid')).toBe('true');
      expect(container.querySelector('#trim-end-error')).not.toBeNull();
      expect(onChange).not.toHaveBeenCalled();
    }
  );

  it('refuses a stale range at submission and focuses the invalid draft', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const onChange = vi.fn();
    let prepare: (() => boolean) | undefined;
    const unregister = vi.fn();
    const dispose = render(
      () => (
        <TrimSelector
          duration={10}
          trimStart={2}
          trimEnd={8}
          onChange={onChange}
          onRegisterSubmission={(callback) => {
            prepare = callback;
            return unregister;
          }}
        />
      ),
      container
    );

    const input = container.querySelector<HTMLInputElement>('#trim-start-input')!;
    input.focus();
    input.value = '9.0';
    input.dispatchEvent(new InputEvent('input', { bubbles: true }));
    input.blur();
    expect(prepare?.()).toBe(false);
    expect(input.value).toBe('9.0');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(input);
    expect(onChange).not.toHaveBeenCalled();

    dispose();
    expect(unregister).toHaveBeenCalledOnce();
  });

  it('attributes an End-before-Start conflict to the edited End field', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const onChange = vi.fn();
    let prepare: (() => boolean) | undefined;
    const dispose = render(
      () => (
        <TrimSelector
          duration={10}
          trimStart={2}
          trimEnd={8}
          onChange={onChange}
          onRegisterSubmission={(callback) => {
            prepare = callback;
            return () => {};
          }}
        />
      ),
      container
    );

    const start = container.querySelector<HTMLInputElement>('#trim-start-input')!;
    const end = container.querySelector<HTMLInputElement>('#trim-end-input')!;
    end.focus();
    end.value = '1.0';
    end.dispatchEvent(new InputEvent('input', { bubbles: true }));
    expect(prepare?.()).toBe(false);
    expect(document.activeElement).toBe(end);
    end.blur();
    expect(prepare?.()).toBe(false);
    expect(end.value).toBe('1.0');
    expect(end.getAttribute('aria-invalid')).toBe('true');
    expect(start.getAttribute('aria-invalid')).toBeNull();
    expect(document.activeElement).toBe(end);
    expect(onChange).not.toHaveBeenCalled();

    dispose();
  });

  it('attributes malformed and out-of-bounds drafts to their own fields', () => {
    for (const [field, value] of [
      ['start', 'not-a-time'],
      ['start', '11.0'],
      ['end', 'not-a-time'],
      ['end', '11.0'],
    ] as const) {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const onChange = vi.fn();
      let prepare: (() => boolean) | undefined;
      const dispose = render(
        () => (
          <TrimSelector
            duration={10}
            trimStart={2}
            trimEnd={8}
            onChange={onChange}
            onRegisterSubmission={(callback) => {
              prepare = callback;
              return () => {};
            }}
          />
        ),
        container
      );
      const input = container.querySelector<HTMLInputElement>(`#trim-${field}-input`)!;
      input.focus();
      input.value = value;
      input.dispatchEvent(new InputEvent('input', { bubbles: true }));
      expect(prepare?.()).toBe(false);
      expect(input.value).toBe(value);
      expect(input.getAttribute('aria-invalid')).toBe('true');
      expect(document.activeElement).toBe(input);
      expect(onChange).not.toHaveBeenCalled();
      dispose();
      container.remove();
    }
  });

  it('focuses Start when both edited boundaries already have relation errors', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    let prepare: (() => boolean) | undefined;
    const dispose = render(
      () => (
        <TrimSelector
          duration={10}
          trimStart={2}
          trimEnd={8}
          onChange={() => {}}
          onRegisterSubmission={(callback) => {
            prepare = callback;
            return () => {};
          }}
        />
      ),
      container
    );
    const start = container.querySelector<HTMLInputElement>('#trim-start-input')!;
    const end = container.querySelector<HTMLInputElement>('#trim-end-input')!;
    start.focus();
    start.value = '9.0';
    start.dispatchEvent(new InputEvent('input', { bubbles: true }));
    start.blur();
    end.focus();
    end.value = '1.0';
    end.dispatchEvent(new InputEvent('input', { bubbles: true }));
    end.blur();

    expect(prepare?.()).toBe(false);
    expect(start.getAttribute('aria-invalid')).toBe('true');
    expect(end.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(start);
    dispose();
  });

  it('submits two pending valid drafts as one range, including the full-duration end', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const changes: Array<[number, number]> = [];
    const [range, setRange] = createSignal<[number, number]>([2, 8]);
    let prepare: (() => boolean) | undefined;
    const dispose = render(
      () => (
        <TrimSelector
          duration={10}
          trimStart={range()[0]}
          trimEnd={range()[1]}
          onChange={(start, end) => {
            changes.push([start, end]);
            setRange([start, end]);
          }}
          onRegisterSubmission={(callback) => {
            prepare = callback;
            return () => {
              prepare = undefined;
            };
          }}
        />
      ),
      container
    );

    const start = container.querySelector<HTMLInputElement>('#trim-start-input')!;
    const end = container.querySelector<HTMLInputElement>('#trim-end-input')!;
    start.focus();
    start.value = '9.0';
    start.dispatchEvent(new InputEvent('input', { bubbles: true }));
    start.blur();
    expect(start.getAttribute('aria-invalid')).toBe('true');
    end.focus();
    end.value = '10.0';
    end.dispatchEvent(new InputEvent('input', { bubbles: true }));

    expect(prepare?.()).toBe(true);
    expect(changes).toEqual([[9, 0]]);
    expect(start.value).toBe('0:09.0');
    expect(end.value).toBe('0:10.0');
    expect(start.getAttribute('aria-invalid')).toBeNull();
    expect(end.getAttribute('aria-invalid')).toBeNull();

    dispose();
    expect(prepare).toBeUndefined();
  });

  it('keeps per-input error slots stable and associated across validation states', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    render(
      () => <TrimSelector duration={10} trimStart={2} trimEnd={8} onChange={() => {}} />,
      container
    );

    const startInput = container.querySelector<HTMLInputElement>('#trim-start-input')!;
    const endInput = container.querySelector<HTMLInputElement>('#trim-end-input')!;
    const startSlot = container.querySelector<HTMLElement>('#trim-start-error')!;
    const endSlot = container.querySelector<HTMLElement>('#trim-end-error')!;

    expect(startSlot).not.toBeNull();
    expect(endSlot).not.toBeNull();
    expect(startSlot.parentElement).toBe(startInput.parentElement?.parentElement);
    expect(endSlot.parentElement).toBe(endInput.parentElement?.parentElement);
    expect(startInput.parentElement?.tagName).toBe('LABEL');
    expect(endInput.parentElement?.tagName).toBe('LABEL');
    expect(startInput.getAttribute('aria-describedby')).toBe('trim-start-error');
    expect(endInput.getAttribute('aria-describedby')).toBe('trim-end-error');
    expect(startSlot.textContent).toBe('');
    expect(endSlot.textContent).toBe('');

    startInput.focus();
    startInput.value = '9.0';
    startInput.dispatchEvent(new InputEvent('input', { bubbles: true }));
    startInput.blur();

    expect(container.querySelector('#trim-start-error')).toBe(startSlot);
    expect(startSlot.textContent).not.toBe('');

    startInput.focus();
    startInput.value = '2.0';
    startInput.dispatchEvent(new InputEvent('input', { bubbles: true }));

    expect(container.querySelector('#trim-start-error')).toBe(startSlot);
    expect(startSlot.textContent).toBe('');
  });

  it('keeps rounded half presets active after applying them', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const changes: Array<[number, number]> = [];
    const TestHarness = () => {
      const [range, setRange] = createSignal<[number, number]>([0, 0]);
      return (
        <TrimSelector
          duration={9.9}
          trimStart={range()[0]}
          trimEnd={range()[1]}
          onChange={(start, end) => {
            changes.push([start, end]);
            setRange([start, end]);
          }}
        />
      );
    };
    render(TestHarness, container);

    const select = container.querySelector<HTMLSelectElement>('[data-testid="trim-more-presets"]')!;
    select.value = 'first-half';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    expect(changes.at(-1)).toEqual([0, 5]);
    expect(select.value).toBe('first-half');

    select.value = 'second-half';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    expect(changes.at(-1)).toEqual([5, 0]);
    expect(select.value).toBe('second-half');
  });

  it('keeps common presets visible', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const onChange = vi.fn();
    render(
      () => <TrimSelector duration={40} trimStart={0} trimEnd={0} onChange={onChange} />,
      container
    );

    expect(container.querySelectorAll('[data-testid^="trim-preset-"]')).toHaveLength(3);
    expect(
      container.querySelectorAll<HTMLSelectElement>('[data-testid="trim-more-presets"] option')
    ).toHaveLength(7);

    expect(container.querySelector('[data-testid="trim-preview-button"]')).toBeNull();
  });
});
