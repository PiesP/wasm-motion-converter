// SPDX-License-Identifier: MIT
// Copyright (c) 2025-2026 PiesP

import { useLocale } from '@hooks/use-locale';
import type { TFunction } from '@t/i18n-types';
import { formatNumber, formatPercent } from '@utils/intl-utils';
import {
  clampToStep,
  formatTimePrecise,
  isFullDuration,
  MICROSECONDS_PER_SECOND,
  normalizeTrimSeconds,
  secondsToMicroseconds,
  type StepTrimFrame,
  type TrimBoundary,
  parseTimeInput,
  TRIM_END_FULL_DURATION,
  TRIM_STEP,
} from '@utils/trim-time';
import type { Component } from 'solid-js';
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from 'solid-js';

const STEP = TRIM_STEP;
const LARGE_STEP = 1;
const TIMELINE_DIVISIONS = Array.from({ length: 8 }, (_, index) => index);

interface TrimSelectorProps {
  duration: number;
  trimStart: number;
  trimEnd: number;
  estimatedFps?: number | undefined;
  disabled?: boolean | undefined;
  onChange: (start: number, end: number) => void;
  onSeek?: ((seconds: number) => void) | undefined;
  onEdit?: (() => void) | undefined;
  stepFrame?: StepTrimFrame | undefined;
  onRegisterSubmission?: ((prepare: () => boolean) => () => void) | undefined;
}

interface TrimPreset {
  id: string;
  label: string;
  start: number;
  end: number;
}

export function formatTrimSummary(
  durationSeconds: number,
  totalDurationSeconds: number,
  frameCount: number,
  locale: string,
  t: TFunction
): string {
  const duration = formatNumber(durationSeconds, locale, {
    minimumFractionDigits: 1,
    maximumFractionDigits: durationSeconds < 0.1 ? 6 : 3,
  });
  const percent = formatPercent(
    totalDurationSeconds > 0 ? (durationSeconds / totalDurationSeconds) * 100 : 0,
    locale
  );
  const frames = formatNumber(frameCount, locale);
  return t('trim.summary', { duration, percent, frames });
}

const TrimSelector: Component<TrimSelectorProps> = (props) => {
  const { t, locale } = useLocale();
  const fps = (): number => props.estimatedFps ?? 15;

  const duration = createMemo(() => normalizeTrimSeconds(props.duration));
  const effectiveEnd = createMemo(() => {
    return isFullDuration(props.trimEnd)
      ? duration()
      : Math.min(normalizeTrimSeconds(props.trimEnd), duration());
  });
  const trimDuration = createMemo(() => effectiveEnd() - props.trimStart);
  const startPct = createMemo(() =>
    props.duration <= 0 ? 0 : (props.trimStart / props.duration) * 100
  );
  const endPct = createMemo(() =>
    props.duration <= 0 ? 100 : (effectiveEnd() / props.duration) * 100
  );
  const isDefault = createMemo(() => props.trimStart === 0 && isFullDuration(props.trimEnd));
  const frameCount = createMemo(() =>
    trimDuration() > 0 ? Math.max(1, Math.round(trimDuration() * fps())) : 0
  );
  const maxStart = createMemo(
    () => Math.max(0, secondsToMicroseconds(effectiveEnd()) - 1) / MICROSECONDS_PER_SECOND
  );
  const minEnd = createMemo(
    () =>
      Math.min(secondsToMicroseconds(duration()), secondsToMicroseconds(props.trimStart) + 1) /
      MICROSECONDS_PER_SECOND
  );

  const coarseMaxStart = createMemo(() =>
    Math.max(props.trimStart, normalizeTrimSeconds(effectiveEnd() - STEP))
  );
  const coarseMinEnd = createMemo(() =>
    Math.min(effectiveEnd(), normalizeTrimSeconds(props.trimStart + STEP))
  );

  const [dragging, setDragging] = createSignal<'start' | 'end' | null>(null);
  const [startFocused, setStartFocused] = createSignal(false);
  const [endFocused, setEndFocused] = createSignal(false);
  const [startText, setStartText] = createSignal(formatTimePrecise(props.trimStart));
  const [endText, setEndText] = createSignal(formatTimePrecise(effectiveEnd()));
  const [startError, setStartError] = createSignal<string | null>(null);
  const [endError, setEndError] = createSignal<string | null>(null);
  const [seekPosition, setSeekPosition] = createSignal(props.trimStart);
  const seekPct = createMemo(() =>
    props.duration <= 0 ? 0 : (seekPosition() / props.duration) * 100
  );
  let trackRef: HTMLFieldSetElement | undefined;
  let startInputRef: HTMLInputElement | undefined;
  let endInputRef: HTMLInputElement | undefined;
  let lastEditedField: 'start' | 'end' | undefined;
  let startDraftEdited = false;
  let endDraftEdited = false;
  let activePointerId: number | null = null;
  let activeHandle: HTMLButtonElement | null = null;
  let previousCursor: string | null = null;

  createEffect(() => {
    if (!startFocused() && !startError()) setStartText(formatTimePrecise(props.trimStart));
  });
  createEffect(() => {
    if (!endFocused() && !endError()) setEndText(formatTimePrecise(effectiveEnd()));
  });

  const normalizeEnd = (seconds: number): number =>
    seconds >= duration() ? TRIM_END_FULL_DURATION : seconds;

  const seekPreview = (seconds: number): void => {
    const value = Math.max(0, Math.min(seconds, duration()));
    setSeekPosition(value);
    props.onSeek?.(value);
  };

  const seekBoundary = (boundary: TrimBoundary, seconds: number, start: number): void => {
    // End is exclusive. Seek inside it, including when it is the file duration.
    seekPreview(
      boundary === 'start'
        ? seconds
        : Math.max(start, (secondsToMicroseconds(seconds) - 1) / MICROSECONDS_PER_SECOND)
    );
  };

  const updateStart = (seconds: number, coarse = true): number => {
    const value = Math.max(
      0,
      Math.min(coarse ? clampToStep(seconds) : seconds, coarse ? coarseMaxStart() : maxStart())
    );
    if (value !== props.trimStart) props.onChange(value, props.trimEnd);
    seekBoundary('start', value, value);
    return value;
  };

  const updateEnd = (seconds: number, coarse = true): number => {
    const candidate = coarse
      ? seconds >= duration() - STEP / 2
        ? duration()
        : clampToStep(seconds)
      : seconds;
    const value = Math.max(coarse ? coarseMinEnd() : minEnd(), Math.min(candidate, duration()));
    const normalized = normalizeEnd(value);
    if (value !== effectiveEnd()) props.onChange(props.trimStart, normalized);
    seekBoundary('end', value, props.trimStart);
    return value;
  };

  const clientXToSeconds = (clientX: number): number => {
    if (!trackRef) return 0;
    const rect = trackRef.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    return normalizeTrimSeconds(ratio * duration());
  };

  const startDrag = (event: PointerEvent, handle: 'start' | 'end') => {
    if (props.disabled || activePointerId !== null) return;
    event.preventDefault();
    event.stopPropagation();
    const target = event.currentTarget as HTMLButtonElement;
    target.setPointerCapture(event.pointerId);
    activePointerId = event.pointerId;
    activeHandle = target;
    previousCursor = document.body.style.cursor;
    document.body.style.cursor = 'ew-resize';
    setDragging(handle);
  };

  const onPointerMove = (event: PointerEvent) => {
    const handle = dragging();
    if (
      !handle ||
      !trackRef ||
      props.disabled ||
      event.pointerId !== activePointerId ||
      event.currentTarget !== activeHandle
    ) {
      return;
    }
    const seconds = clientXToSeconds(event.clientX);
    if (handle === 'start') updateStart(seconds);
    else updateEnd(seconds);
  };

  const stopDragging = (event?: PointerEvent) => {
    if (activePointerId === null || (event && event.pointerId !== activePointerId)) return;
    const pointerId = activePointerId;
    const target = activeHandle;
    activePointerId = null;
    activeHandle = null;
    setDragging(null);
    if (previousCursor !== null) document.body.style.cursor = previousCursor;
    previousCursor = null;
    if (target?.hasPointerCapture(pointerId)) target.releasePointerCapture(pointerId);
  };

  createEffect(() => {
    if (props.disabled) stopDragging();
  });

  onCleanup(() => stopDragging());

  const handleStartKeyDown = (event: KeyboardEvent) => {
    if (props.disabled) return;
    let nextValue = props.trimStart;
    const increment = event.shiftKey ? LARGE_STEP : STEP;
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowUp':
        nextValue += increment;
        break;
      case 'ArrowLeft':
      case 'ArrowDown':
        nextValue -= increment;
        break;
      case 'PageUp':
        nextValue += LARGE_STEP;
        break;
      case 'PageDown':
        nextValue -= LARGE_STEP;
        break;
      case 'Home':
        nextValue = 0;
        break;
      case 'End':
        nextValue = coarseMaxStart();
        break;
      default:
        return;
    }
    event.preventDefault();
    updateStart(nextValue);
  };

  const handleEndKeyDown = (event: KeyboardEvent) => {
    if (props.disabled) return;
    let nextValue = effectiveEnd();
    const increment = event.shiftKey ? LARGE_STEP : STEP;
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowUp':
        nextValue += increment;
        break;
      case 'ArrowLeft':
      case 'ArrowDown':
        nextValue -= increment;
        break;
      case 'PageUp':
        nextValue += LARGE_STEP;
        break;
      case 'PageDown':
        nextValue -= LARGE_STEP;
        break;
      case 'Home':
        nextValue = coarseMinEnd();
        break;
      case 'End':
        nextValue = props.duration;
        break;
      default:
        return;
    }
    event.preventDefault();
    updateEnd(nextValue);
  };

  const handleReset = () => {
    if (props.disabled) return;
    props.onChange(0, TRIM_END_FULL_DURATION);
    seekPreview(0);
    startDraftEdited = false;
    endDraftEdited = false;
    setStartError(null);
    setEndError(null);
  };

  const primaryPresets = createMemo<TrimPreset[]>(() => {
    const duration = props.duration;
    const presets: TrimPreset[] = [
      { id: 'full', label: t('trim.full'), start: 0, end: TRIM_END_FULL_DURATION },
    ];
    if (duration > 5) {
      presets.push({ id: 'first-5', label: t('trim.first5s'), start: 0, end: 5 });
      presets.push({
        id: 'last-5',
        label: t('trim.last5s'),
        start: clampToStep(Math.max(0, duration - 5)),
        end: TRIM_END_FULL_DURATION,
      });
    }
    return presets;
  });

  const additionalPresets = createMemo<TrimPreset[]>(() => {
    const duration = props.duration;
    const presets: TrimPreset[] = [];
    if (duration > 15) {
      presets.push({ id: 'first-15', label: t('trim.first15s'), start: 0, end: 15 });
      presets.push({
        id: 'last-15',
        label: t('trim.last15s'),
        start: clampToStep(Math.max(0, duration - 15)),
        end: TRIM_END_FULL_DURATION,
      });
    }
    if (duration > 30) {
      presets.push({ id: 'first-30', label: t('trim.first30s'), start: 0, end: 30 });
      presets.push({
        id: 'last-30',
        label: t('trim.last30s'),
        start: clampToStep(Math.max(0, duration - 30)),
        end: TRIM_END_FULL_DURATION,
      });
    }
    if (duration >= 2) {
      const half = clampToStep(duration / 2);
      presets.push({ id: 'first-half', label: t('trim.firstHalf'), start: 0, end: half });
      presets.push({
        id: 'second-half',
        label: t('trim.secondHalf'),
        start: half,
        end: TRIM_END_FULL_DURATION,
      });
    }
    return presets;
  });

  const isPresetActive = (preset: TrimPreset): boolean =>
    secondsToMicroseconds(props.trimStart) === secondsToMicroseconds(preset.start) &&
    (preset.end === TRIM_END_FULL_DURATION
      ? isFullDuration(props.trimEnd)
      : secondsToMicroseconds(effectiveEnd()) === secondsToMicroseconds(preset.end));

  const activeAdditionalPreset = createMemo(
    () => additionalPresets().find((preset) => isPresetActive(preset))?.id ?? ''
  );

  const applyPreset = (preset: TrimPreset) => {
    if (props.disabled) return;
    props.onChange(clampToStep(preset.start), preset.end === 0 ? 0 : clampToStep(preset.end));
    seekPreview(preset.start);
    startDraftEdited = false;
    endDraftEdited = false;
    setStartError(null);
    setEndError(null);
  };

  const parseDraft = (text: string): number | null => {
    const seconds = parseTimeInput(text);
    if (seconds === null || seconds < 0) return null;
    const microseconds = secondsToMicroseconds(seconds);
    return Number.isSafeInteger(microseconds) ? microseconds / MICROSECONDS_PER_SECOND : null;
  };

  const commitStartText = () => {
    if (!startDraftEdited && startText() === formatTimePrecise(props.trimStart)) {
      setStartFocused(false);
      return;
    }
    const parsed = parseDraft(startText());
    if (parsed === null || parsed < 0 || parsed >= effectiveEnd()) {
      setStartError(t('trim.invalidStart', { end: formatTimePrecise(effectiveEnd()) }));
      setStartFocused(false);
      return;
    }
    setStartError(null);
    const value = updateStart(parsed, false);
    setStartText(formatTimePrecise(value));
    startDraftEdited = false;
    setStartFocused(false);
  };

  const commitEndText = () => {
    if (!endDraftEdited && endText() === formatTimePrecise(effectiveEnd())) {
      setEndFocused(false);
      return;
    }
    const parsed = parseDraft(endText());
    if (parsed === null || parsed <= props.trimStart || parsed > duration()) {
      setEndError(
        t('trim.invalidEnd', {
          start: formatTimePrecise(props.trimStart),
          duration: formatTimePrecise(props.duration),
        })
      );
      setEndFocused(false);
      return;
    }
    setEndError(null);
    const value = updateEnd(parsed, false);
    setEndText(formatTimePrecise(value));
    endDraftEdited = false;
    setEndFocused(false);
  };

  const prepareSubmission = (): boolean => {
    const unchangedStart = !startDraftEdited && startText() === formatTimePrecise(props.trimStart);
    const unchangedEnd = !endDraftEdited && endText() === formatTimePrecise(effectiveEnd());
    const start = unchangedStart ? props.trimStart : parseDraft(startText());
    const end = unchangedEnd ? effectiveEnd() : parseDraft(endText());
    const startValid = start !== null && start >= 0 && start < duration();
    const endValid = end !== null && end > 0 && end <= duration();

    if (!startValid || start === null) {
      setStartError(
        t('trim.invalidStart', {
          end: formatTimePrecise(endValid && end !== null ? end : effectiveEnd()),
        })
      );
      startInputRef?.focus();
      return false;
    }
    if (!endValid || end === null) {
      setEndError(
        t('trim.invalidEnd', {
          start: formatTimePrecise(start ?? props.trimStart),
          duration: formatTimePrecise(props.duration),
        })
      );
      endInputRef?.focus();
      return false;
    }
    if (start >= end) {
      if (startError() || (!endError() && lastEditedField !== 'end')) {
        setStartError(t('trim.invalidStart', { end: formatTimePrecise(end) }));
        startInputRef?.focus();
      } else {
        setEndError(
          t('trim.invalidEnd', {
            start: formatTimePrecise(start),
            duration: formatTimePrecise(props.duration),
          })
        );
        endInputRef?.focus();
      }
      return false;
    }

    const edited = !unchangedStart && (unchangedEnd || lastEditedField !== 'end') ? 'start' : 'end';
    const normalizedEnd = unchangedEnd ? props.trimEnd : normalizeEnd(end);
    setStartError(null);
    setEndError(null);
    setStartText(formatTimePrecise(start));
    setEndText(formatTimePrecise(end));
    startDraftEdited = false;
    endDraftEdited = false;
    if (start !== props.trimStart || normalizedEnd !== props.trimEnd) {
      props.onChange(start, normalizedEnd);
      seekBoundary(edited, edited === 'start' ? start : end, start);
    }
    return true;
  };

  let activeStep:
    | { controller: AbortController; start: number; end: number; duration: number }
    | undefined;
  const [stepping, setStepping] = createSignal(false);
  const [stepUnavailable, setStepUnavailable] = createSignal(false);

  const cancelStep = (): void => {
    activeStep?.controller.abort();
    activeStep = undefined;
    setStepping(false);
  };

  createEffect(() => {
    const start = props.trimStart;
    const end = props.trimEnd;
    const sourceDuration = props.duration;
    if (
      !props.stepFrame ||
      props.disabled ||
      (activeStep &&
        (activeStep.start !== start ||
          activeStep.end !== end ||
          activeStep.duration !== sourceDuration))
    ) {
      cancelStep();
    }
    setStepUnavailable(false);
  });
  onCleanup(cancelStep);

  const editDraft = (): void => {
    cancelStep();
    setStepUnavailable(false);
    props.onEdit?.();
  };

  const stepBoundary = async (boundary: TrimBoundary, direction: -1 | 1): Promise<void> => {
    const step = props.stepFrame;
    if (!step || props.disabled || !prepareSubmission()) return;
    cancelStep();
    const controller = new AbortController();
    activeStep = {
      controller,
      start: props.trimStart,
      end: props.trimEnd,
      duration: props.duration,
    };
    setStepping(true);
    setStepUnavailable(false);
    let seconds: number | null = null;
    try {
      seconds = await step(boundary, direction, controller.signal);
    } catch {
      // An unavailable source timestamp leaves the committed interval intact.
    }
    if (controller.signal.aborted) return;
    activeStep = undefined;
    setStepping(false);
    const value = seconds === null ? null : normalizeTrimSeconds(seconds);
    const current = boundary === 'start' ? props.trimStart : effectiveEnd();
    if (
      value === null ||
      !Number.isFinite(value) ||
      (value - current) * direction <= 0 ||
      value < 0 ||
      (boundary === 'start'
        ? value >= effectiveEnd()
        : value <= props.trimStart || value > duration())
    ) {
      setStepUnavailable(true);
      return;
    }
    if (boundary === 'start') setStartText(formatTimePrecise(updateStart(value, false)));
    else setEndText(formatTimePrecise(updateEnd(value, false)));
  };

  let unregisterSubmission: (() => void) | undefined;
  onMount(() => {
    unregisterSubmission = props.onRegisterSubmission?.(prepareSubmission);
  });
  onCleanup(() => unregisterSubmission?.());

  const handleStartTextKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      commitStartText();
    } else if (event.key === 'Escape') {
      setStartText(formatTimePrecise(props.trimStart));
      setStartError(null);
      startDraftEdited = false;
      (event.currentTarget as HTMLInputElement).blur();
    }
  };

  const handleEndTextKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      commitEndText();
    } else if (event.key === 'Escape') {
      setEndText(formatTimePrecise(effectiveEnd()));
      setEndError(null);
      endDraftEdited = false;
      (event.currentTarget as HTMLInputElement).blur();
    }
  };

  const controlClass =
    'min-h-11 sm:min-h-9 rounded-md border border-border-control bg-bg-elevated px-3 text-xs font-medium transition-colors hover:border-brand hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/60 disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:transition-none';
  const inputClass =
    'mt-1 min-h-11 w-full rounded-md border border-border-control bg-bg-elevated px-3 text-right font-mono text-sm tabular-nums text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/60 disabled:cursor-not-allowed disabled:opacity-50';
  const handleClass = (which: 'start' | 'end'): string =>
    [
      'absolute top-1/2 z-20 h-14 w-11 -translate-x-1/2 -translate-y-1/2 touch-none cursor-ew-resize rounded-md',
      'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-offset-2 focus-visible:ring-offset-bg-panel',
      'disabled:cursor-not-allowed disabled:opacity-50',
      dragging() === which ? 'scale-105' : '',
    ]
      .filter(Boolean)
      .join(' ');

  const frameButtons = (boundary: TrimBoundary) => (
    <div class="mt-2 grid grid-cols-2 gap-1">
      <For each={[-1, 1] as const}>
        {(direction) => (
          <button
            type="button"
            class={`${controlClass} px-1 text-base text-text-secondary`}
            data-testid={`trim-${boundary}-frame-${direction === -1 ? 'previous' : 'next'}`}
            title={frameStepLabel(boundary, direction)}
            aria-label={frameStepLabel(boundary, direction)}
            aria-describedby="trim-frame-step-status"
            disabled={props.disabled || !props.stepFrame}
            aria-busy={stepping()}
            onClick={() => void stepBoundary(boundary, direction)}
          >
            <span aria-hidden="true" dir="ltr">
              {direction === -1 ? '−1' : '+1'}
            </span>
          </button>
        )}
      </For>
    </div>
  );

  const frameStepLabel = (boundary: TrimBoundary, direction: -1 | 1): string => {
    if (boundary === 'start') {
      return t(direction === -1 ? 'trim.startPreviousFrame' : 'trim.startNextFrame');
    }
    return t(direction === -1 ? 'trim.endPreviousFrame' : 'trim.endNextFrame');
  };

  return (
    <section class="space-y-4" data-testid="trim-selector" aria-labelledby="trim-heading">
      <div class="flex min-h-11 items-center justify-between gap-3 sm:min-h-9">
        <h3 id="trim-heading" class="text-sm font-semibold text-text-primary">
          {t('trim.range')}
        </h3>
        <Show when={!isDefault()}>
          <button
            type="button"
            onClick={handleReset}
            disabled={props.disabled}
            data-testid="trim-reset-button"
            class={`${controlClass} text-text-secondary`}
          >
            {t('trim.reset')}
          </button>
        </Show>
      </div>

      <div class="px-8" dir="ltr">
        <div class="mb-1.5 flex justify-between text-[11px] tabular-nums text-text-tertiary">
          <span>{formatTimePrecise(0)}</span>
          <span>{formatTimePrecise(props.duration)}</span>
        </div>
        <fieldset
          ref={trackRef}
          class={`relative m-0 h-14 min-w-0 select-none overflow-visible rounded-lg border border-border-control bg-bg-elevated p-0 ${props.disabled ? 'pointer-events-none opacity-50' : ''}`}
          aria-describedby="trim-summary"
          data-testid="trim-timeline"
          disabled={props.disabled}
        >
          <legend class="sr-only">{t('trim.range')}</legend>
          <div
            class="pointer-events-none absolute inset-0 grid grid-cols-8 overflow-hidden rounded-lg"
            aria-hidden="true"
          >
            <For each={TIMELINE_DIVISIONS}>
              {() => <span class="border-r border-border-standard last:border-r-0" />}
            </For>
          </div>
          <div
            class="pointer-events-none absolute inset-y-0 left-0 rounded-l-lg bg-black/20"
            style={{ width: `${startPct()}%` }}
            aria-hidden="true"
          />
          <div
            class="pointer-events-none absolute inset-y-0 rounded-lg border-y-2 border-brand bg-brand/15 transition-[left,width] duration-100 motion-reduce:transition-none"
            style={{ left: `${startPct()}%`, width: `${endPct() - startPct()}%` }}
            aria-hidden="true"
          />
          <div
            class="pointer-events-none absolute inset-y-0 right-0 rounded-r-lg bg-black/20"
            style={{ width: `${100 - endPct()}%` }}
            aria-hidden="true"
          />
          <div
            class="pointer-events-none absolute inset-y-0 z-10 w-0.5 -translate-x-1/2 bg-text-primary/70 shadow-sm"
            style={{ left: `${seekPct()}%` }}
            aria-hidden="true"
          />
          <input
            type="range"
            min={0}
            max={props.duration}
            step={STEP}
            value={seekPosition()}
            disabled={props.disabled}
            aria-label={t('trim.timeline')}
            class="absolute inset-0 z-10 h-full w-full cursor-pointer appearance-none opacity-0 disabled:cursor-not-allowed"
            onInput={(event) => seekPreview(Number(event.currentTarget.value))}
          />

          <button
            type="button"
            data-handle="start"
            data-testid="trim-start-handle"
            class={handleClass('start')}
            style={{ left: `${startPct()}%` }}
            onPointerDown={(event) => startDrag(event, 'start')}
            onPointerMove={onPointerMove}
            onPointerUp={stopDragging}
            onPointerCancel={stopDragging}
            onLostPointerCapture={stopDragging}
            role="slider"
            aria-label={t('trim.start')}
            aria-valuemin={0}
            aria-valuemax={coarseMaxStart()}
            aria-valuenow={props.trimStart}
            aria-valuetext={formatTimePrecise(props.trimStart)}
            disabled={props.disabled}
            onKeyDown={handleStartKeyDown}
          >
            <span
              class="pointer-events-none absolute inset-y-1 left-1/2 w-3 -translate-x-1/2 rounded-md border-2 border-brand bg-bg-elevated shadow-md"
              aria-hidden="true"
            >
              <span class="absolute inset-y-2 left-1/2 w-0.5 -translate-x-1/2 rounded-full bg-brand" />
            </span>
          </button>
          <button
            type="button"
            data-handle="end"
            data-testid="trim-end-handle"
            class={handleClass('end')}
            style={{ left: `${endPct()}%` }}
            onPointerDown={(event) => startDrag(event, 'end')}
            onPointerMove={onPointerMove}
            onPointerUp={stopDragging}
            onPointerCancel={stopDragging}
            onLostPointerCapture={stopDragging}
            role="slider"
            aria-label={t('trim.end')}
            aria-valuemin={coarseMinEnd()}
            aria-valuemax={props.duration}
            aria-valuenow={effectiveEnd()}
            aria-valuetext={formatTimePrecise(effectiveEnd())}
            disabled={props.disabled}
            onKeyDown={handleEndKeyDown}
          >
            <span
              class="pointer-events-none absolute inset-y-1 left-1/2 w-3 -translate-x-1/2 rounded-md border-2 border-brand bg-bg-elevated shadow-md"
              aria-hidden="true"
            >
              <span class="absolute inset-y-2 left-1/2 w-0.5 -translate-x-1/2 rounded-full bg-brand" />
            </span>
          </button>

          <Show when={dragging()}>
            {(handle) => (
              <div
                class="pointer-events-none absolute -top-8 z-30 -translate-x-1/2 whitespace-nowrap rounded-md bg-text-primary px-2 py-1 font-mono text-xs font-semibold tabular-nums text-bg-base shadow-lg"
                style={{ left: `${handle() === 'start' ? startPct() : endPct()}%` }}
              >
                {formatTimePrecise(handle() === 'start' ? props.trimStart : effectiveEnd())}
              </div>
            )}
          </Show>
        </fieldset>
      </div>

      <div class="grid grid-cols-2 gap-3">
        <div>
          <label for="trim-start-input" class="text-xs font-medium text-text-secondary">
            {t('trim.startLabel')}
            <input
              ref={startInputRef}
              id="trim-start-input"
              name="trim-start"
              type="text"
              inputmode="decimal"
              dir="ltr"
              value={startText()}
              disabled={props.disabled}
              autocomplete="off"
              aria-invalid={startError() ? 'true' : undefined}
              aria-describedby="trim-start-error"
              onInput={(event) => {
                editDraft();
                lastEditedField = 'start';
                startDraftEdited = true;
                setStartText(event.currentTarget.value);
                setStartError(null);
              }}
              onFocus={() => setStartFocused(true)}
              onBlur={commitStartText}
              onKeyDown={handleStartTextKeyDown}
              class={inputClass}
            />
          </label>
          <p
            id="trim-start-error"
            class="block min-h-[1lh] pt-1 text-xs text-status-danger"
            role="alert"
          >
            {startError() ?? ''}
          </p>
          {frameButtons('start')}
        </div>
        <div>
          <label for="trim-end-input" class="text-xs font-medium text-text-secondary">
            {t('trim.endLabel')}
            <input
              ref={endInputRef}
              id="trim-end-input"
              name="trim-end"
              type="text"
              inputmode="decimal"
              dir="ltr"
              value={endText()}
              disabled={props.disabled}
              autocomplete="off"
              aria-invalid={endError() ? 'true' : undefined}
              aria-describedby="trim-end-error"
              onInput={(event) => {
                editDraft();
                lastEditedField = 'end';
                endDraftEdited = true;
                setEndText(event.currentTarget.value);
                setEndError(null);
              }}
              onFocus={() => setEndFocused(true)}
              onBlur={commitEndText}
              onKeyDown={handleEndTextKeyDown}
              class={inputClass}
            />
          </label>
          <p
            id="trim-end-error"
            class="block min-h-[1lh] pt-1 text-xs text-status-danger"
            role="alert"
          >
            {endError() ?? ''}
          </p>
          {frameButtons('end')}
        </div>
      </div>

      <p id="trim-frame-step-status" role="status" class="text-xs text-text-tertiary">
        {stepping()
          ? t('trim.findingFrame')
          : stepUnavailable()
            ? t('trim.noAdjacentFrame')
            : !props.stepFrame
              ? t('trim.frameSteppingUnavailable')
              : ''}
      </p>

      <p id="trim-summary" class="text-xs text-text-tertiary" data-testid="trim-summary">
        {formatTrimSummary(trimDuration(), props.duration, frameCount(), locale(), t)}
      </p>

      <div class="space-y-2">
        <span class="block text-xs font-medium text-text-secondary">{t('trim.quickSelect')}</span>
        <div class="flex flex-wrap gap-2">
          <For each={primaryPresets()}>
            {(preset) => (
              <button
                type="button"
                onClick={() => applyPreset(preset)}
                disabled={props.disabled}
                aria-pressed={isPresetActive(preset)}
                data-testid={`trim-preset-${preset.id}`}
                class={`${controlClass} ${isPresetActive(preset) ? 'border-brand bg-brand/15 text-text-primary' : 'text-text-secondary'}`}
              >
                {preset.label}
              </button>
            )}
          </For>
          <Show when={additionalPresets().length > 0}>
            <select
              value={activeAdditionalPreset()}
              disabled={props.disabled}
              aria-label={t('trim.morePresets')}
              data-testid="trim-more-presets"
              class={`${controlClass} cursor-pointer appearance-auto pe-8 text-text-secondary`}
              onChange={(event) => {
                const preset = additionalPresets().find(
                  (item) => item.id === event.currentTarget.value
                );
                if (preset) applyPreset(preset);
              }}
            >
              <option value="">{t('trim.morePresets')}</option>
              <For each={additionalPresets()}>
                {(preset) => <option value={preset.id}>{preset.label}</option>}
              </For>
            </select>
          </Show>
        </div>
      </div>
    </section>
  );
};

export default TrimSelector;
