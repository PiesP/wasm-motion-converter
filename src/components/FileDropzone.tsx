// SPDX-License-Identifier: MIT
// Copyright (c) 2025-2026 PiesP
// Video camera icon: Heroicons v1, Copyright (c) 2020 Refactoring UI Inc. (MIT).

import { useLocale } from '@hooks/use-locale';
import type { StepTrimFrame } from '@utils/trim-time';
import type { Component } from 'solid-js';
import {
  createEffect,
  createMemo,
  createRenderEffect,
  createSignal,
  onCleanup,
  Show,
  splitProps,
} from 'solid-js';

import ProgressBar from './ProgressBar';
import TrimSelector from './TrimSelector';

const SELECTION_FEEDBACK_DURATION_MS = 500;
const FIRST_PREVIEW_FRAME_SEEK_SECONDS = 0.001;
const JOIN_WINDOW_SECONDS = 0.5;
type PreviewMode = 'once' | 'repeat' | 'join' | 'candidate';

interface PreviewRun {
  video: HTMLVideoElement;
  url: string;
  segments: ReadonlyArray<readonly [number, number]>;
  repeat: boolean;
  segment: number;
  start: number;
  end: number;
  candidateEnd: number | undefined;
}

interface FileDropzoneProps {
  onFileSelected: (file: File) => void;
  onCancel?: (() => void) | undefined;
  cancelDisabled?: boolean | undefined;
  cancelLabel?: string | undefined;
  disabled?: boolean | undefined;
  progress?: number | null | undefined;
  busy?: boolean | undefined;
  status?: string | undefined;
  statusMessage?: string | undefined;
  outputSizeWarning?: string | undefined;
  showElapsedTime?: boolean | undefined;
  startTime?: number | undefined;
  estimatedSecondsRemaining?: (number | null) | undefined;
  memoryUsage?: (string | null) | undefined;
  subPhaseLabel?: string | undefined;
  previewUrl?: (string | null) | undefined;
  phase?: ('demuxing' | 'decoding' | 'encoding' | 'assembling') | undefined;
  outputFrames?: number | undefined;
  fileName?: string | undefined;
  fileSize?: number | undefined;
  metadataSummary?: string | undefined;
  duration?: number | undefined;
  estimatedFps?: number | undefined;
  trimStart?: number | undefined;
  trimEnd?: number | undefined;
  onTrimChange?: ((start: number, end: number) => void) | undefined;
  onTrimEdit?: (() => void) | undefined;
  stepFrame?: StepTrimFrame | undefined;
  candidateEnd?: number | undefined;
  onRegisterTrimSubmission?: ((prepare: () => boolean) => () => void) | undefined;
}

const FileDropzone: Component<FileDropzoneProps> = (props) => {
  const { t } = useLocale();
  const [local] = splitProps(props, [
    'onFileSelected',
    'onCancel',
    'cancelDisabled',
    'cancelLabel',
    'disabled',
    'progress',
    'busy',
    'status',
    'statusMessage',
    'outputSizeWarning',
    'showElapsedTime',
    'startTime',
    'estimatedSecondsRemaining',
    'memoryUsage',
    'subPhaseLabel',
    'previewUrl',
    'phase',
    'outputFrames',
    'fileName',
    'fileSize',
    'metadataSummary',
    'duration',
    'estimatedFps',
    'trimStart',
    'trimEnd',
    'onTrimChange',
    'onTrimEdit',
    'stepFrame',
    'candidateEnd',
    'onRegisterTrimSubmission',
  ]);
  const [isDragging, setIsDragging] = createSignal(false);
  const [justSelected, setJustSelected] = createSignal(false);
  const [previewMode, setPreviewMode] = createSignal<PreviewMode>();
  const isSelectionPreviewing = () => previewMode() !== undefined;
  let previewRun: PreviewRun | undefined;
  let surface: HTMLCanvasElement | undefined;
  let surfaceCtx: CanvasRenderingContext2D | null = null;
  let surfaceCtxOwner: HTMLCanvasElement | undefined;
  let lastPaintedTimestamp: number | null = null;

  let previewTick: number | undefined;
  let prepareTrimSubmission: (() => boolean) | undefined;
  const registerTrimSubmission = (prepare: () => boolean): (() => void) => {
    prepareTrimSubmission = prepare;
    const unregister = local.onRegisterTrimSubmission?.(prepare);
    return () => {
      if (prepareTrimSubmission === prepare) prepareTrimSubmission = undefined;
      unregister?.();
    };
  };
  const [focusAfterSelection, setFocusAfterSelection] = createSignal(false);
  const [previewUnavailable, setPreviewUnavailable] = createSignal(false);
  let fileInputElement: HTMLInputElement | undefined;
  let previewVideoElement: HTMLVideoElement | undefined;
  let changeFileButton: HTMLButtonElement | undefined;
  let selectionFeedbackTimeout: ReturnType<typeof setTimeout> | undefined;
  let previewUrlBeforeSelection: string | null | undefined;
  let disposed = false;

  const isBusy = createMemo(() => local.busy ?? !!local.status);
  const isInteractive = createMemo(() => !local.disabled && !isBusy());
  const hasFile = createMemo(() => !!local.previewUrl);
  const hasSelectionPreview = createMemo(() => (local.duration ?? 0) > 0 && !!local.onTrimChange);
  const ariaLabel = createMemo(() => {
    if (local.disabled) return t('dropzone.selectFile');
    if (hasFile() && !isBusy()) return t('dropzone.changeFile');
    return t('dropzone.selectFile');
  });
  const effectiveTrimEnd = createMemo(() => {
    const duration = local.duration ?? 0;
    const trimEnd = local.trimEnd ?? 0;
    return trimEnd === 0 || trimEnd > duration ? duration : trimEnd;
  });

  const endSelectionPreview = (): void => {
    if (surface) {
      surface.width = 0;
      surface.height = 0;
    }
    previewRun = undefined;
    setPreviewMode(undefined);
    if (previewTick !== undefined) cancelAnimationFrame(previewTick);
    previewTick = undefined;
  };

  const stopSelectionPreview = (): void => {
    endSelectionPreview();
    lastPaintedTimestamp = null;
    previewVideoElement?.pause();
  };

  const bindPreviewSource = (video: HTMLVideoElement): void => {
    createRenderEffect(() => {
      const url = local.previewUrl;
      stopSelectionPreview();
      setPreviewUnavailable(false);
      if (!url) return;
      video.src = url;
      onCleanup(() => {
        video.removeAttribute('src');
        // Dropping a video from the DOM can leave its media load active.
        video.load();
      });
    });
  };

  const seekPreview = (seconds: number): void => {
    stopSelectionPreview();
    const video = previewVideoElement;
    if (!video || video.readyState < HTMLMediaElement.HAVE_METADATA) return;
    const duration = Number.isFinite(video.duration) ? video.duration : (local.duration ?? 0);
    video.currentTime = Math.max(0, Math.min(seconds, duration));
  };

  const revealInitialPreviewFrame = (): void => {
    const video = previewVideoElement;
    if (!video || video.readyState < HTMLMediaElement.HAVE_METADATA) return;
    const duration = Number.isFinite(video.duration) ? video.duration : (local.duration ?? 0);
    const start = local.trimStart ?? 0;
    const frameTime = start > 0 ? start : Math.min(FIRST_PREVIEW_FRAME_SEEK_SECONDS, duration);
    video.currentTime = Math.max(0, Math.min(frameTime, duration));
  };

  const handlePreviewLoadedMetadata = (event: Event): void => {
    const video = event.currentTarget;
    if (disposed || video !== previewVideoElement || !local.previewUrl) return;
    if (previewVideoElement.currentSrc && previewVideoElement.currentSrc !== local.previewUrl)
      return;
    setPreviewUnavailable(false);
    revealInitialPreviewFrame();
  };

  const handleTrimChange = (start: number, end: number): void => {
    stopSelectionPreview();
    local.onTrimChange?.(start, end);
  };

  const handleTrimEdit = (): void => {
    stopSelectionPreview();
    local.onTrimEdit?.();
  };

  const ownsPreview = (run: PreviewRun): boolean =>
    !disposed &&
    previewRun === run &&
    run.video === previewVideoElement &&
    run.url === local.previewUrl;

  const playPreview = (run: PreviewRun): void => {
    void run.video.play().then(
      () => {
        if (ownsPreview(run)) setPreviewUnavailable(false);
      },
      () => {
        if (!ownsPreview(run)) return;
        stopSelectionPreview();
        setPreviewUnavailable(true);
      }
    );
  };

  const advancePreview = (ended = false): void => {
    const run = previewRun;
    if (!run || !ownsPreview(run)) return;
    const video = run.video;
    const segment = run.segments[run.segment]!;
    if (!ended && (video.seeking || video.currentTime < segment[1])) return;
    if (!run.repeat) {
      stopSelectionPreview();
      video.currentTime = segment[0];
      return;
    }
    run.segment = (run.segment + 1) % run.segments.length;
    lastPaintedTimestamp = null;
    video.currentTime = run.segments[run.segment]![0];
    if (ended || video.paused) playPreview(run);
  };

  // Keep the last admitted image visible while an asynchronous seek is
  // pending. The compositor can advance the underlying video past the cut
  // before the next animation tick runs.
  const paintPreview = (run: PreviewRun): void => {
    const video = run.video;
    if (
      !surface ||
      video.seeking ||
      video.readyState < 2 ||
      !video.videoWidth ||
      !video.videoHeight
    )
      return;
    const [start, end] = run.segments[run.segment]!;
    // A compositor callback can refer to an older image. Check and draw
    // the same immutable snapshot, including when the UI thread was late.
    const frame = new VideoFrame(video);
    try {
      if (
        frame.timestamp >= Math.round(end * 1e6) ||
        (frame.timestamp < Math.round(start * 1e6) && video.currentTime > start + 0.001)
      )
        return;
      if (frame.timestamp === lastPaintedTimestamp && surface.width > 0) return;
      if (!surface.width) {
        const ratio = Math.min(1, 1280 / Math.max(video.videoWidth, video.videoHeight));
        surface.width = Math.max(1, Math.round(video.videoWidth * ratio));
        surface.height = Math.max(1, Math.round(video.videoHeight * ratio));
        lastPaintedTimestamp = null;
      }
      if (surfaceCtxOwner !== surface) {
        surfaceCtx = surface.getContext('2d');
        surfaceCtxOwner = surface;
      }
      surfaceCtx?.drawImage(frame, 0, 0, surface.width, surface.height);
      lastPaintedTimestamp = frame.timestamp;
    } finally {
      frame.close();
    }
  };
  const monitorPreview = (run: PreviewRun): void => {
    previewTick = requestAnimationFrame(() => {
      previewTick = undefined;
      if (!ownsPreview(run)) return;
      paintPreview(run);
      advancePreview();
      if (ownsPreview(run)) monitorPreview(run);
    });
  };

  const toggleSelectionPreview = (mode: PreviewMode): void => {
    if (previewMode() === mode || (mode === 'once' && isSelectionPreviewing())) {
      stopSelectionPreview();
      return;
    }
    if (prepareTrimSubmission?.() === false) return;
    const video = previewVideoElement;
    const url = local.previewUrl;
    if (!video || !url) return;
    if (previewUnavailable() && video.readyState < HTMLMediaElement.HAVE_METADATA) {
      setPreviewUnavailable(false);
      video.load();
      return;
    }
    if (video.readyState < HTMLMediaElement.HAVE_METADATA) return;
    const start = local.trimStart ?? 0;
    const end = mode === 'candidate' ? local.candidateEnd : effectiveTrimEnd();
    if (end === undefined || end <= start) return;
    const join = mode === 'join' || mode === 'candidate';
    const segments: PreviewRun['segments'] =
      join && end - start > 2 * JOIN_WINDOW_SECONDS
        ? [
            [end - JOIN_WINDOW_SECONDS, end],
            [start, start + JOIN_WINDOW_SECONDS],
          ]
        : [[start, end]];
    // Invalidate the old run before seeking. A late play result may belong
    // to the same element and source, including after a restart.
    endSelectionPreview();
    const run: PreviewRun = {
      video,
      url,
      segments,
      repeat: mode !== 'once',
      segment: 0,
      start,
      end: effectiveTrimEnd(),
      candidateEnd: local.candidateEnd,
    };
    previewRun = run;
    setPreviewMode(mode);
    video.currentTime = segments[0]![0];
    playPreview(run);
    monitorPreview(run);
  };

  const handlePreviewError = (event: Event): void => {
    const video = event.currentTarget;
    if (disposed || video !== previewVideoElement || !local.previewUrl) return;
    if (previewVideoElement.currentSrc && previewVideoElement.currentSrc !== local.previewUrl)
      return;
    stopSelectionPreview();
    setPreviewUnavailable(true);
  };

  const handlePreviewTimeUpdate = (): void => advancePreview();

  const handlePreviewPause = (event: Event): void => {
    const run = previewRun;
    if (!run || event.currentTarget !== run.video || !run.video.paused || !ownsPreview(run)) return;
    // A native pause queued at EOF precedes ended; repeats resume in ended.
    if (!run.video.ended) endSelectionPreview();
  };

  const handlePreviewEnded = (event: Event): void => {
    const run = previewRun;
    if (!run || event.currentTarget !== run.video || !run.video.ended || !ownsPreview(run)) return;
    advancePreview(true);
  };

  createEffect(() => {
    const start = local.trimStart ?? 0;
    const end = effectiveTrimEnd();
    const candidateEnd = local.candidateEnd;
    const interactive = isInteractive();
    if (
      previewRun &&
      (!interactive ||
        previewRun.start !== start ||
        previewRun.end !== end ||
        previewRun.candidateEnd !== candidateEnd)
    ) {
      stopSelectionPreview();
    }
  });

  createEffect(() => {
    if (!focusAfterSelection() || !hasFile() || !isInteractive()) return;
    queueMicrotask(() => {
      if (disposed || !focusAfterSelection() || !hasFile() || !isInteractive()) return;
      const active = document.activeElement;
      if (active === document.body || active === fileInputElement || !active?.isConnected) {
        changeFileButton?.focus();
      }
      setFocusAfterSelection(false);
    });
  });

  const clearSelectionFeedbackTimeout = (): void => {
    if (selectionFeedbackTimeout === undefined) return;
    clearTimeout(selectionFeedbackTimeout);
    selectionFeedbackTimeout = undefined;
  };

  createEffect(() => {
    const acceptedUrl = local.previewUrl;
    if (
      previewUrlBeforeSelection === undefined ||
      !acceptedUrl ||
      acceptedUrl === previewUrlBeforeSelection
    )
      return;

    previewUrlBeforeSelection = undefined;
    setJustSelected(true);
    selectionFeedbackTimeout = setTimeout(() => {
      selectionFeedbackTimeout = undefined;
      setJustSelected(false);
    }, SELECTION_FEEDBACK_DURATION_MS);
  });

  onCleanup(() => {
    disposed = true;
    stopSelectionPreview();
    clearSelectionFeedbackTimeout();
  });

  const selectFile = (files?: FileList | null): void => {
    const file = files?.[0];
    if (!file) return;

    clearSelectionFeedbackTimeout();
    setJustSelected(false);
    previewUrlBeforeSelection = local.previewUrl ?? null;
    local.onFileSelected(file);
    setFocusAfterSelection(true);
  };

  const openFilePicker = (): void => {
    if (!isInteractive()) return;
    fileInputElement?.click();
  };

  const handleDragOver = (event: DragEvent): void => {
    event.preventDefault();
    if (!isInteractive()) return;
    setIsDragging(true);
  };

  const handleDragLeave = (): void => {
    setIsDragging(false);
  };

  const handleDrop = (event: DragEvent): void => {
    event.preventDefault();
    setIsDragging(false);
    if (!isInteractive()) return;
    selectFile(event.dataTransfer?.files);
  };

  const handleFileInput = (event: Event): void => {
    const target = event.target as HTMLInputElement;
    selectFile(target.files);
    target.value = '';
  };

  const previewModeControlClass =
    'min-h-target-minimum rounded-md border border-border-control bg-bg-elevated px-3 text-xs font-medium text-text-secondary hover:border-brand hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus aria-pressed:border-brand aria-pressed:bg-brand/15 disabled:cursor-not-allowed disabled:opacity-50';

  return (
    <div class="relative">
      {/* Cancel button — fixed top-right during conversion, outside interactive dropzone to avoid nested controls (axe: Interactive controls must not be nested) */}
      <Show when={isBusy() && Boolean(local.onCancel)}>
        <button
          type="button"
          onClick={local.onCancel}
          disabled={local.cancelDisabled}
          class="absolute right-3 top-3 z-10 inline-flex min-w-target-minimum min-h-target-minimum items-center justify-center rounded-full border border-border-standard bg-bg-panel text-text-secondary transition-colors hover:bg-bg-elevated disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
          aria-label={local.cancelLabel ?? t('dropzone.cancelConversion')}
          title={local.cancelLabel ?? t('dropzone.cancelConversion')}
          data-testid="dropzone-cancel-button"
        >
          <svg class="h-3.5 w-3.5" fill="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <rect x="6" y="6" width="12" height="12" rx="1" />
          </svg>
        </button>
      </Show>
      {/* This drag-and-drop group needs native file, cancellation, and progress controls; fieldset disabled semantics would block them. */}
      <div
        class={`relative rounded-lg border border-dashed transition-[background-color,border-color] duration-300 ${
          isDragging()
            ? 'border-brand bg-white/[0.04]'
            : isInteractive()
              ? 'border-border-standard hover:border-brand hover:bg-white/[0.04] bg-white/[0.02]'
              : 'border-white/[0.06] bg-white/[0.01]'
        } ${isBusy() ? 'p-4' : hasFile() ? 'p-4' : 'p-6 sm:p-12'}`}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        role="group"
        aria-label={ariaLabel()}
        aria-busy={isBusy()}
        data-testid="dropzone"
      >
        <input
          ref={(el) => {
            fileInputElement = el;
          }}
          id="file-upload"
          name="file-upload"
          type="file"
          class="absolute opacity-0 w-0 h-0 overflow-hidden"
          accept="video/*"
          onChange={handleFileInput}
          disabled={!isInteractive()}
          aria-hidden="true"
          tabIndex={-1}
          data-testid="file-input"
          autocomplete="off"
        />
        {/* Busy state: compact progress card (아이디어 1 — 통합 카드) */}
        <Show when={isBusy()}>
          <div class="space-y-3">
            {/* File header with compact metadata summary */}
            <Show when={hasFile()}>
              <div class="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-2 gap-y-1 text-xs text-text-tertiary">
                <svg
                  class="h-3.5 w-3.5 shrink-0"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  aria-hidden="true"
                >
                  <path
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    stroke-width="2"
                    d="M15 10l4.553-2.276A1 1 0 0121 8.618v6.764a1 1 0 01-1.447.894L15 14M5 18h8a2 2 0 002-2V8a2 2 0 00-2-2H5a2 2 0 00-2 2v8a2 2 0 002 2z"
                  />
                </svg>
                <span class="min-w-0 truncate font-medium">{local.fileName}</span>
                <Show when={local.fileSize}>
                  <span class="col-start-2 min-w-0 truncate text-text-tertiary">
                    {local.metadataSummary}
                  </span>
                </Show>
              </div>
            </Show>

            {/* Video preview thumbnail during conversion */}
            <Show when={hasFile() && local.previewUrl}>
              <div class="relative mx-auto w-full max-w-xs overflow-hidden rounded-lg bg-black">
                <video
                  ref={bindPreviewSource}
                  class="w-full aspect-video object-contain opacity-60"
                  muted
                  playsinline
                  preload="metadata"
                  aria-label={t('dropzone.preview')}
                />
              </div>
            </Show>

            {/* Compact progress bar */}
            <div class="max-w-md mx-auto">
              <ProgressBar
                progress={local.progress ?? null}
                busy={isBusy()}
                status={local.status || t('dropzone.processing')}
                statusMessage={local.statusMessage}
                outputSizeWarning={local.outputSizeWarning}
                showSpinner={false}
                showElapsedTime={local.showElapsedTime}
                startTime={local.startTime}
                estimatedSecondsRemaining={local.estimatedSecondsRemaining}
                memoryUsage={local.memoryUsage}
                layout="vertical"
                phase={local.phase}
                outputFrames={local.outputFrames}
                compact={true}
              />
            </div>
          </div>
        </Show>

        {/* Interactive state: dropzone or file selected card */}
        <Show
          when={isInteractive()}
          fallback={
            <Show when={!isBusy()}>
              <div class="text-center text-sm text-text-tertiary">
                {local.status || t('dropzone.processing')}
              </div>
            </Show>
          }
        >
          {/* File selected but not yet converting: show preview card (아이디어 1) */}
          <Show when={hasFile() && !isBusy()}>
            <div class="space-y-3 animate-in fade-in duration-300">
              {/* File header */}
              <div class="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 text-xs text-text-tertiary">
                <svg
                  class="h-3.5 w-3.5 shrink-0"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  aria-hidden="true"
                >
                  <path
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    stroke-width="2"
                    d="M15 10l4.553-2.276A1 1 0 0121 8.618v6.764a1 1 0 01-1.447.894L15 14M5 18h8a2 2 0 002-2V8a2 2 0 00-2-2H5a2 2 0 00-2 2v8a2 2 0 002 2z"
                  />
                </svg>
                <span class="min-w-0 truncate font-medium">{local.fileName}</span>
                <button
                  ref={changeFileButton}
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    openFilePicker();
                  }}
                  class="ml-auto inline-flex min-w-target-minimum min-h-target-minimum shrink-0 items-center justify-center rounded-md px-2 text-brand hover:text-brand-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus cursor-pointer"
                  data-testid="change-file-button"
                >
                  {t('dropzone.changeFile')}
                </button>
                <Show when={local.fileSize}>
                  <span class="col-start-2 col-end-4 min-w-0 truncate text-text-tertiary">
                    {local.metadataSummary}
                  </span>
                </Show>
              </div>

              {/* Video preview */}
              <Show when={local.previewUrl}>
                <div
                  class="relative overflow-hidden rounded-lg bg-black shadow-md"
                  data-testid="selection-preview-player"
                >
                  <video
                    ref={(element) => {
                      previewVideoElement = element;
                      onCleanup(() => {
                        if (previewVideoElement !== element) return;
                        previewVideoElement = undefined;
                        endSelectionPreview();
                      });
                      bindPreviewSource(element);
                    }}
                    id="selection-preview-video"
                    class="block w-full aspect-video bg-black"
                    muted
                    playsinline
                    preload="metadata"
                    aria-label={t('dropzone.preview')}
                    onLoadedMetadata={handlePreviewLoadedMetadata}
                    onError={handlePreviewError}
                    onSeeked={() => {
                      if (previewRun && ownsPreview(previewRun)) paintPreview(previewRun);
                    }}
                    onTimeUpdate={handlePreviewTimeUpdate}
                    onEnded={handlePreviewEnded}
                    onPause={handlePreviewPause}
                  />
                  <canvas
                    ref={surface}
                    aria-hidden="true"
                    class="absolute inset-0 h-full w-full bg-black object-contain pointer-events-none"
                    hidden={!isSelectionPreviewing()}
                  />
                  <Show when={hasSelectionPreview()}>
                    <button
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation();
                        toggleSelectionPreview('once');
                      }}
                      disabled={local.disabled}
                      aria-controls="selection-preview-video"
                      aria-pressed={isSelectionPreviewing()}
                      data-testid="trim-preview-button"
                      class="absolute bottom-3 left-3 z-10 inline-flex min-h-target-minimum max-w-[calc(100%_-_1.5rem)] items-center justify-center gap-2 rounded-button border border-border-standard bg-bg-panel px-4 py-2 text-sm font-medium text-text-primary shadow-lg transition-colors hover:bg-bg-elevated focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-offset-2 focus-visible:ring-offset-black disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:transition-none"
                    >
                      <Show
                        when={isSelectionPreviewing()}
                        fallback={
                          <svg
                            class="h-4 w-4 shrink-0"
                            viewBox="0 0 20 20"
                            fill="currentColor"
                            aria-hidden="true"
                          >
                            <path d="M5.5 3.8a1 1 0 0 1 1.5-.86l8.5 5.2a1 1 0 0 1 0 1.72L7 15.06a1 1 0 0 1-1.5-.86V3.8Z" />
                          </svg>
                        }
                      >
                        <svg
                          class="h-4 w-4 shrink-0"
                          viewBox="0 0 20 20"
                          fill="currentColor"
                          aria-hidden="true"
                        >
                          <rect x="5" y="4" width="4" height="12" rx="1" />
                          <rect x="11" y="4" width="4" height="12" rx="1" />
                        </svg>
                      </Show>
                      <span class="truncate">
                        {isSelectionPreviewing()
                          ? t('trim.stopPreview')
                          : previewUnavailable()
                            ? t('dropzone.retryPreview')
                            : t('trim.previewSelection')}
                      </span>
                    </button>
                  </Show>
                </div>
              </Show>

              <Show when={hasSelectionPreview()}>
                <div class="flex flex-wrap gap-2">
                  <button
                    type="button"
                    class={previewModeControlClass}
                    disabled={local.disabled}
                    aria-controls="selection-preview-video"
                    aria-pressed={previewMode() === 'repeat'}
                    data-testid="trim-repeat-preview-button"
                    onClick={() => toggleSelectionPreview('repeat')}
                  >
                    {t('trim.repeatSelection')}
                  </button>
                  <button
                    type="button"
                    class={previewModeControlClass}
                    disabled={local.disabled}
                    aria-controls="selection-preview-video"
                    aria-pressed={previewMode() === 'join'}
                    data-testid="trim-join-preview-button"
                    onClick={() => toggleSelectionPreview('join')}
                  >
                    {t('trim.previewJoin')}
                  </button>
                  <Show when={local.candidateEnd !== undefined}>
                    <button
                      type="button"
                      class={previewModeControlClass}
                      disabled={local.disabled}
                      aria-controls="selection-preview-video"
                      aria-pressed={previewMode() === 'candidate'}
                      data-testid="trim-candidate-preview-button"
                      onClick={() => toggleSelectionPreview('candidate')}
                    >
                      {t('trim.previewCandidate')}
                    </button>
                  </Show>
                </div>
                <p class="text-xs text-text-tertiary">{t('trim.sourcePreviewHelp')}</p>
              </Show>

              <Show when={previewUnavailable()}>
                <p
                  role="status"
                  class="rounded-md border border-border-standard bg-bg-elevated px-3 py-2 text-sm text-text-secondary"
                  data-testid="selection-preview-unavailable"
                >
                  {t('dropzone.previewUnavailable')}
                </p>
              </Show>

              <Show when={hasSelectionPreview()}>
                <div class="border-t border-border-standard pt-4" data-testid="input-range-editor">
                  <Show when={local.previewUrl} keyed>
                    {(_source) => (
                      <TrimSelector
                        duration={local.duration!}
                        trimStart={local.trimStart ?? 0}
                        trimEnd={local.trimEnd ?? 0}
                        estimatedFps={local.estimatedFps}
                        disabled={local.disabled}
                        onChange={handleTrimChange}
                        onEdit={handleTrimEdit}
                        onSeek={seekPreview}
                        onRegisterSubmission={registerTrimSubmission}
                        stepFrame={local.stepFrame}
                      />
                    )}
                  </Show>
                </div>
              </Show>
            </div>
          </Show>

          {/* Empty state: dropzone */}
          <Show when={!hasFile()}>
            <div class="text-center">
              <svg
                class="mx-auto h-8 w-8 sm:h-12 sm:w-12 text-text-tertiary"
                stroke="currentColor"
                fill="none"
                viewBox="0 0 48 48"
                aria-hidden="true"
              >
                <path
                  d="M15 8h18a3 3 0 013 3v26a3 3 0 01-3 3H15a3 3 0 01-3-3V11a3 3 0 013-3z"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                />
                <path
                  d="M20 18l8 5-8 5v-10z"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  fill="currentColor"
                  fill-opacity="0.15"
                />
              </svg>
              <div class="mt-4">
                <button
                  type="button"
                  onClick={openFilePicker}
                  class="inline-flex items-center px-4 py-3 min-h-target-minimum text-sm font-medium rounded-button text-brand-foreground bg-brand hover:bg-brand-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-focus transition-colors cursor-pointer"
                  disabled={!isInteractive()}
                  data-testid="choose-file-button"
                >
                  {t('dropzone.chooseVideo')}
                </button>
              </div>
              <p class="mt-2 text-sm text-text-tertiary">{t('dropzone.dropHere')}</p>
              <p class="mt-1 text-xs text-text-tertiary">{t('dropzone.formats')}</p>
            </div>
          </Show>
        </Show>

        <Show when={justSelected()}>
          <div class="mt-2 text-center text-sm text-status-success">
            {t('dropzone.selectedVideo')}
          </div>
        </Show>
      </div>
    </div>
  );
};

export default FileDropzone;
