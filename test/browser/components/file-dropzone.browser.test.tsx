// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import FileDropzone from '@components/FileDropzone';
import { setVideoPreviewUrl, videoPreviewUrl } from '@stores/conversion-store';
import { batch, createSignal } from 'solid-js';
import { render } from 'solid-js/web';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('@hooks/use-locale', () => ({
  useLocale: () => ({
    locale: () => 'en',
    t: (key: string) => key,
  }),
}));

function selectFile(input: HTMLInputElement, name: string): void {
  const file = new File(['video'], name, { type: 'video/mp4' });
  const files = {
    0: file,
    item: (index: number) => (index === 0 ? file : null),
    length: 1,
  } as unknown as FileList;
  Object.defineProperty(input, 'files', { configurable: true, value: files });
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function mountControllablePreview(end = 3) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  const [url, setUrl] = createSignal('blob:first');
  const [busy, setBusy] = createSignal(false);
  const dispose = render(
    () => (
      <FileDropzone
        onFileSelected={() => {}}
        previewUrl={url()}
        busy={busy()}
        duration={10}
        trimStart={2}
        trimEnd={end}
        onTrimChange={() => {}}
      />
    ),
    container
  );
  const video = container.querySelector<HTMLVideoElement>('#selection-preview-video')!;
  const button = container.querySelector<HTMLButtonElement>('[data-testid="trim-preview-button"]')!;
  Object.defineProperty(video, 'readyState', {
    configurable: true,
    value: HTMLMediaElement.HAVE_METADATA,
  });
  const attempts: { resolve: () => void; reject: (error: Error) => void }[] = [];
  vi.spyOn(video, 'play').mockImplementation(
    () =>
      new Promise<void>((resolve, reject) => {
        attempts.push({ resolve, reject });
      })
  );
  vi.spyOn(video, 'pause').mockImplementation(() => {
    video.dispatchEvent(new Event('pause'));
  });
  const unavailable = () =>
    container.querySelector('[data-testid="selection-preview-unavailable"]') !== null;
  return { container, video, button, attempts, setUrl, setBusy, dispose, unavailable };
}

describe('FileDropzone', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it.each(['resolve', 'reject'] as const)(
    'ignores a retired play attempt when the same selection returns (%s)',
    async (outcome) => {
      const { container, video, button, attempts, setBusy, dispose, unavailable } =
        mountControllablePreview();
      try {
        button.click();
        expect(button.getAttribute('aria-pressed')).toBe('true');
        setBusy(true);
        expect(video.isConnected).toBe(false);
        if (outcome === 'reject') attempts[0]!.reject(new Error('retired preview'));
        else attempts[0]!.resolve();
        await Promise.resolve();
        setBusy(false);
        const restored = container.querySelector('[data-testid="trim-preview-button"]')!;
        expect(restored).not.toBe(button);
        expect(restored.getAttribute('aria-pressed')).toBe('false');
        expect(unavailable()).toBe(false);
      } finally {
        dispose();
      }
    }
  );

  it('unloads interactive and busy videos before revoking the replaced input preview', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const oldUrl = 'blob:previous-input';
    const newUrl = 'blob:replacement-input';
    const [busy, setBusy] = createSignal(false);
    const unloaded: HTMLMediaElement[] = [];
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(function (
      this: HTMLMediaElement
    ) {
      if (!this.hasAttribute('src')) unloaded.push(this);
    });
    const revocation = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    setVideoPreviewUrl(oldUrl);
    const dispose = render(
      () => <FileDropzone onFileSelected={() => {}} previewUrl={videoPreviewUrl()} busy={busy()} />,
      container
    );
    try {
      const interactive = container.querySelector<HTMLVideoElement>('video')!;
      expect(interactive.getAttribute('src')).toBe(oldUrl);

      setBusy(true);
      const compact = container.querySelector<HTMLVideoElement>('video')!;
      expect(compact).not.toBe(interactive);
      expect(compact.getAttribute('src')).toBe(oldUrl);
      expect(interactive.getAttribute('src')).toBeNull();
      expect(unloaded).toContain(interactive);
      expect(revocation).not.toHaveBeenCalled();

      revocation.mockImplementation((url) => {
        if (url !== oldUrl) return;
        expect(compact.getAttribute('src')).toBeNull();
        expect(unloaded).toContain(compact);
      });
      batch(() => {
        setVideoPreviewUrl(newUrl);
        setBusy(false);
      });
      await Promise.resolve();
      expect(revocation).toHaveBeenCalledExactlyOnceWith(oldUrl);
      expect(container.querySelector('video')?.getAttribute('src')).toBe(newUrl);
    } finally {
      dispose();
      setVideoPreviewUrl(null);
      await Promise.resolve();
    }
  });

  it('replaces the pending timeout when another file is selected', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const [url, setUrl] = createSignal<string | null>(null);
    const onFileSelected = vi.fn((file: File) => setUrl(`blob:${file.name}`));
    const dispose = render(
      () => <FileDropzone onFileSelected={onFileSelected} previewUrl={url()} />,
      container
    );
    const input = container.querySelector<HTMLInputElement>('[data-testid="file-input"]')!;

    selectFile(input, 'first.mp4');
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(250);
    selectFile(input, 'second.mp4');

    expect(onFileSelected).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(1);
    dispose();
  });

  it('clears pending selection feedback when unmounted', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const [url, setUrl] = createSignal<string | null>(null);
    const dispose = render(
      () => (
        <FileDropzone onFileSelected={(file) => setUrl(`blob:${file.name}`)} previewUrl={url()} />
      ),
      container
    );
    const input = container.querySelector<HTMLInputElement>('[data-testid="file-input"]')!;

    selectFile(input, 'video.mp4');
    expect(vi.getTimerCount()).toBe(1);

    dispose();

    expect(vi.getTimerCount()).toBe(0);
  });

  it('confirms an accepted preview only, not an unsupported replacement', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    const [url, setUrl] = createSignal<string | null>('blob:previous');
    const dispose = render(
      () => (
        <FileDropzone
          onFileSelected={(file) => {
            setUrl(null);
            if (file.name !== 'unsupported.txt') {
              setTimeout(() => setUrl(`blob:${file.name}`), 600);
            }
          }}
          previewUrl={url()}
        />
      ),
      container
    );
    const input = container.querySelector<HTMLInputElement>('[data-testid="file-input"]')!;

    selectFile(input, 'unsupported.txt');
    expect(container.textContent).not.toContain('dropzone.selectedVideo');
    expect(container.querySelector('[data-testid="choose-file-button"]')).not.toBeNull();
    expect(vi.getTimerCount()).toBe(0);

    selectFile(input, 'accepted.mp4');
    vi.advanceTimersByTime(600);
    expect(container.textContent).toContain('dropzone.selectedVideo');
    vi.advanceTimersByTime(500);
    expect(container.textContent).not.toContain('dropzone.selectedVideo');
    dispose();
  });

  it('opens the persistent picker for Change and keeps selection on empty picker input', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    const onFileSelected = vi.fn();
    const dispose = render(
      () => (
        <FileDropzone
          onFileSelected={onFileSelected}
          previewUrl="blob:selected"
          fileName="selected.mp4"
          duration={10}
          onTrimChange={() => {}}
        />
      ),
      container
    );
    const input = container.querySelector<HTMLInputElement>('[data-testid="file-input"]')!;
    const change = container.querySelector<HTMLButtonElement>(
      '[data-testid="change-file-button"]'
    )!;
    const openPicker = vi.spyOn(input, 'click').mockImplementation(() => {});
    expect(input).not.toBeNull();
    change.click();
    expect(openPicker).toHaveBeenCalledOnce();
    expect(container.querySelector('#selection-preview-video')).not.toBeNull();

    Object.defineProperty(input, 'files', { configurable: true, value: { length: 0 } });
    input.dispatchEvent(new Event('change', { bubbles: true }));
    expect(onFileSelected).not.toHaveBeenCalled();
    expect(container.querySelector('#selection-preview-video')).not.toBeNull();

    selectFile(input, 'selected.mp4');
    selectFile(input, 'selected.mp4');
    expect(onFileSelected).toHaveBeenCalledTimes(2);
    dispose();
  });

  it('shows preview failure without discarding trim and ignores an old play rejection', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    const [url, setUrl] = createSignal('blob:first');
    const dispose = render(
      () => (
        <FileDropzone
          onFileSelected={() => {}}
          previewUrl={url()}
          duration={10}
          trimStart={2}
          trimEnd={3}
          onTrimChange={() => {}}
        />
      ),
      container
    );
    const video = container.querySelector<HTMLVideoElement>('#selection-preview-video')!;
    Object.defineProperty(video, 'readyState', {
      configurable: true,
      value: HTMLMediaElement.HAVE_METADATA,
    });
    let rejectPlay: (error: Error) => void = () => {};
    vi.spyOn(video, 'play').mockImplementation(
      () => new Promise<void>((_resolve, reject) => (rejectPlay = reject))
    );
    const button = container.querySelector<HTMLButtonElement>(
      '[data-testid="trim-preview-button"]'
    )!;
    button.click();
    rejectPlay(new Error('preview rejected'));
    await Promise.resolve();
    expect(container.querySelector('[data-testid="selection-preview-unavailable"]')).not.toBeNull();
    expect(button.textContent).toContain('dropzone.retryPreview');
    expect(container.querySelector('#trim-start-input')).not.toBeNull();

    video.dispatchEvent(new Event('loadedmetadata'));
    expect(container.querySelector('[data-testid="selection-preview-unavailable"]')).toBeNull();
    button.click();
    setUrl('blob:second');
    rejectPlay(new Error('old preview rejected'));
    await Promise.resolve();
    expect(container.querySelector('[data-testid="selection-preview-unavailable"]')).toBeNull();

    video.dispatchEvent(new Event('error'));
    expect(container.querySelector('[data-testid="selection-preview-unavailable"]')).not.toBeNull();
    dispose();
  });

  it('clears same-source failure only after successful retry, then restores the ordinary stop and end label', async () => {
    const { video, button, attempts, unavailable, dispose } = mountControllablePreview();
    button.click();
    attempts[0]!.reject(new Error('first attempt rejected'));
    await Promise.resolve();
    expect(unavailable()).toBe(true);
    expect(button.textContent).toContain('dropzone.retryPreview');

    button.click();
    expect(unavailable()).toBe(true);
    attempts[1]!.resolve();
    await Promise.resolve();
    expect(unavailable()).toBe(false);
    expect(button.getAttribute('aria-pressed')).toBe('true');

    button.click();
    expect(button.textContent).toContain('trim.previewSelection');
    button.click();
    attempts[2]!.resolve();
    await Promise.resolve();
    Object.defineProperty(video, 'ended', { configurable: true, value: true });
    video.dispatchEvent(new Event('ended'));
    expect(button.textContent).toContain('trim.previewSelection');
    expect(unavailable()).toBe(false);
    dispose();
  });

  it('keeps retry feedback when another attempt fails and ignores old outcomes after stop', async () => {
    const { button, attempts, unavailable, dispose } = mountControllablePreview();
    button.click();
    button.click();
    attempts[0]!.reject(new Error('stopped attempt rejected late'));
    await Promise.resolve();
    expect(unavailable()).toBe(false);

    button.click();
    attempts[1]!.reject(new Error('retry rejected'));
    await Promise.resolve();
    expect(unavailable()).toBe(true);
    button.click();
    expect(unavailable()).toBe(true);
    attempts[2]!.reject(new Error('retry rejected again'));
    await Promise.resolve();
    expect(unavailable()).toBe(true);
    expect(button.textContent).toContain('dropzone.retryPreview');
    dispose();
  });

  it('does not let an old success clear a newer failure, a media error, or a replacement', async () => {
    const { video, button, attempts, setUrl, unavailable, dispose } = mountControllablePreview();
    button.click();
    button.click();
    button.click();
    attempts[1]!.reject(new Error('newer attempt rejected'));
    await Promise.resolve();
    expect(unavailable()).toBe(true);
    attempts[0]!.resolve();
    await Promise.resolve();
    expect(unavailable()).toBe(true);

    button.click();
    video.dispatchEvent(new Event('error'));
    expect(unavailable()).toBe(true);
    attempts[2]!.resolve();
    await Promise.resolve();
    expect(unavailable()).toBe(true);

    button.click();
    setUrl('blob:second');
    attempts[3]!.resolve();
    await Promise.resolve();
    expect(unavailable()).toBe(false);
    dispose();
  });

  it('ignores late rejection after a newer success, native end, and disposal', async () => {
    const { container, video, button, attempts, unavailable, dispose } = mountControllablePreview();
    let ended = false;
    Object.defineProperty(video, 'ended', { configurable: true, get: () => ended });
    button.click();
    button.click();
    button.click();
    attempts[1]!.resolve();
    await Promise.resolve();
    attempts[0]!.reject(new Error('older attempt rejected'));
    await Promise.resolve();
    expect(unavailable()).toBe(false);
    expect(button.getAttribute('aria-pressed')).toBe('true');

    ended = true;
    video.dispatchEvent(new Event('ended'));
    expect(button.getAttribute('aria-pressed')).toBe('false');
    ended = false;
    button.click();
    ended = true;
    video.dispatchEvent(new Event('ended'));
    attempts[2]!.reject(new Error('ended attempt rejected'));
    await Promise.resolve();
    expect(unavailable()).toBe(false);

    button.click();
    dispose();
    attempts[3]!.reject(new Error('disposed attempt rejected'));
    await Promise.resolve();
    expect(container.textContent).toBe('');
  });

  it('keeps a new attempt active when previous pause and end events arrive late', async () => {
    const { video, button, unavailable, dispose } = mountControllablePreview();
    let paused = true;
    Object.defineProperties(video, {
      paused: { configurable: true, get: () => paused },
      ended: { configurable: true, get: () => false },
    });
    const pendingPauses: (() => void)[] = [];
    vi.spyOn(video, 'pause').mockImplementation(() => {
      paused = true;
      pendingPauses.push(() => video.dispatchEvent(new Event('pause')));
    });
    const attempts: { resolve: () => void; reject: (error: Error) => void }[] = [];
    vi.spyOn(video, 'play').mockImplementation(() => {
      paused = false;
      return new Promise<void>((resolve, reject) => attempts.push({ resolve, reject }));
    });

    button.click();
    button.click();
    button.click();
    expect(paused).toBe(false);
    pendingPauses.at(-1)!();
    video.dispatchEvent(new Event('ended'));
    expect(button.getAttribute('aria-pressed')).toBe('true');
    attempts[1]!.resolve();
    await Promise.resolve();
    attempts[0]!.reject(new Error('old stopped attempt'));
    await Promise.resolve();
    expect(button.getAttribute('aria-pressed')).toBe('true');
    expect(unavailable()).toBe(false);
    dispose();
  });

  it('keeps the low-readiness retry route as a metadata reload', async () => {
    const { video, button, attempts, unavailable, dispose } = mountControllablePreview();
    let readyState: number = HTMLMediaElement.HAVE_METADATA;
    Object.defineProperty(video, 'readyState', {
      configurable: true,
      get: () => readyState,
    });
    const load = vi.spyOn(video, 'load').mockImplementation(() => {});
    button.click();
    attempts[0]!.reject(new Error('preview rejected'));
    await Promise.resolve();
    expect(unavailable()).toBe(true);

    readyState = HTMLMediaElement.HAVE_NOTHING;
    button.click();
    expect(load).toHaveBeenCalledOnce();
    expect(attempts).toHaveLength(1);
    expect(unavailable()).toBe(false);
    readyState = HTMLMediaElement.HAVE_METADATA;
    video.dispatchEvent(new Event('loadedmetadata'));
    expect(button.textContent).toContain('trim.previewSelection');
    dispose();
  });

  it('keeps selected-range playback control with the video and preserves focus', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    const dispose = render(
      () => (
        <FileDropzone
          onFileSelected={() => {}}
          previewUrl="blob:selection-preview"
          duration={10}
          trimStart={2}
          trimEnd={4}
          onTrimChange={() => {}}
        />
      ),
      container
    );
    const player = container.querySelector<HTMLElement>('[data-testid="selection-preview-player"]');
    const video = player?.querySelector<HTMLVideoElement>('video');
    const button = player?.querySelector<HTMLButtonElement>('[data-testid="trim-preview-button"]');

    expect(player).not.toBeNull();
    expect(video).not.toBeNull();
    expect(button).not.toBeNull();
    expect(
      container.querySelector('[data-testid="trim-selector"] [data-testid="trim-preview-button"]')
    ).toBeNull();

    Object.defineProperties(video!, {
      readyState: { configurable: true, value: HTMLMediaElement.HAVE_METADATA },
      duration: { configurable: true, value: 10 },
      currentTime: { configurable: true, writable: true, value: 0 },
    });
    const play = vi.fn().mockResolvedValue(undefined);
    const pause = vi.fn(() => video!.dispatchEvent(new Event('pause')));
    Object.defineProperties(video!, {
      play: { configurable: true, value: play },
      pause: { configurable: true, value: pause },
    });

    button!.focus();
    button!.click();
    await Promise.resolve();

    expect(video!.currentTime).toBe(2);
    expect(play).toHaveBeenCalledOnce();
    expect(button!.getAttribute('aria-pressed')).toBe('true');
    expect(document.activeElement).toBe(button);

    video!.currentTime = 4;
    video!.dispatchEvent(new Event('timeupdate'));

    expect(pause).toHaveBeenCalledOnce();
    expect(video!.currentTime).toBe(2);
    expect(button!.getAttribute('aria-pressed')).toBe('false');
    expect(document.activeElement).toBe(button);
    expect(player?.querySelector<HTMLButtonElement>('[data-testid="trim-preview-button"]')).toBe(
      button
    );

    dispose();
  });

  it('loops the tail into the head without modifying trim and stops on an invalid draft', async () => {
    const { container, video, attempts, dispose } = mountControllablePreview(4);
    try {
      Object.defineProperties(video, {
        currentTime: { configurable: true, writable: true, value: 0 },
        paused: { configurable: true, value: false },
        seeking: { configurable: true, value: false },
      });
      const join = container.querySelector<HTMLButtonElement>(
        '[data-testid="trim-join-preview-button"]'
      )!;
      join.click();
      expect(video.currentTime).toBe(3.5);
      attempts[0]!.resolve();
      await Promise.resolve();
      for (let cycle = 0; cycle < 3; cycle++) {
        video.currentTime = 4;
        video.dispatchEvent(new Event('timeupdate'));
        expect(video.currentTime).toBe(2);
        video.currentTime = 2.5;
        video.dispatchEvent(new Event('timeupdate'));
        expect(video.currentTime).toBe(3.5);
      }
      expect(join.getAttribute('aria-pressed')).toBe('true');
      const input = container.querySelector<HTMLInputElement>('#trim-start-input')!;
      input.focus();
      input.value = 'invalid';
      input.dispatchEvent(new InputEvent('input', { bubbles: true }));
      expect(join.getAttribute('aria-pressed')).toBe('false');
      join.click();
      expect(attempts).toHaveLength(1);
      expect(input.getAttribute('aria-invalid')).toBe('true');
      video.currentTime = 4;
      video.dispatchEvent(new Event('timeupdate'));
      expect(video.currentTime).toBe(4);
    } finally {
      dispose();
    }
  });

  it('repeats a one-frame selection when the head and tail windows overlap', async () => {
    const end = 2.016667;
    const { container, video, attempts, dispose } = mountControllablePreview(end);
    try {
      Object.defineProperties(video, {
        currentTime: { configurable: true, writable: true, value: 0 },
        paused: { configurable: true, value: false },
        seeking: { configurable: true, value: false },
      });
      const join = container.querySelector<HTMLButtonElement>(
        '[data-testid="trim-join-preview-button"]'
      )!;
      join.click();
      expect(video.currentTime).toBe(2);
      attempts[0]!.resolve();
      await Promise.resolve();
      video.currentTime = end;
      video.dispatchEvent(new Event('timeupdate'));
      expect(video.currentTime).toBe(2);
      expect(join.getAttribute('aria-pressed')).toBe('true');
    } finally {
      dispose();
    }
  });

  it('requests the first decodable frame when a selected preview is remounted', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    const dispose = render(
      () => (
        <FileDropzone
          onFileSelected={() => {}}
          previewUrl="blob:selection-preview"
          duration={10}
          trimStart={0}
          trimEnd={0}
          onTrimChange={() => {}}
        />
      ),
      container
    );
    const video = container.querySelector<HTMLVideoElement>('#selection-preview-video')!;
    Object.defineProperties(video, {
      readyState: { configurable: true, value: HTMLMediaElement.HAVE_METADATA },
      duration: { configurable: true, value: 10 },
      currentTime: { configurable: true, writable: true, value: 0 },
    });

    video.dispatchEvent(new Event('loadedmetadata'));

    expect(video.currentTime).toBe(0.001);
    dispose();
  });
});
