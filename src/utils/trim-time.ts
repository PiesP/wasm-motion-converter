// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

export const TRIM_END_FULL_DURATION = 0;
export const TRIM_STEP = 0.1;
export const MICROSECONDS_PER_SECOND = 1_000_000;
export type TrimBoundary = 'start' | 'end';
export type StepTrimFrame = (
  boundary: TrimBoundary,
  direction: -1 | 1,
  signal: AbortSignal
) => Promise<number | null>;

export function secondsToMicroseconds(seconds: number): number {
  return Math.round(seconds * MICROSECONDS_PER_SECOND);
}

export function normalizeTrimSeconds(seconds: number): number {
  return secondsToMicroseconds(seconds) / MICROSECONDS_PER_SECOND;
}

export function isFullDuration(trimEnd: number): boolean {
  return trimEnd === TRIM_END_FULL_DURATION;
}

export function getTrimmedDurationSeconds(
  durationSeconds: number,
  trimStartSeconds: number,
  trimEndSeconds: number
): number {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return 0;

  const endSeconds =
    !Number.isFinite(trimEndSeconds) || trimEndSeconds <= TRIM_END_FULL_DURATION
      ? durationSeconds
      : Math.min(durationSeconds, trimEndSeconds);
  const startSeconds = Math.min(
    durationSeconds,
    Math.max(0, Number.isFinite(trimStartSeconds) ? trimStartSeconds : 0)
  );

  return Math.max(0, endSeconds - startSeconds);
}

export function formatTimePrecise(seconds: number): string {
  const totalUs = Number.isFinite(seconds) ? Math.max(0, secondsToMicroseconds(seconds)) : 0;
  const totalSeconds = Math.floor(totalUs / MICROSECONDS_PER_SECOND);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const fractionalUs = totalUs % MICROSECONDS_PER_SECOND;
  const fraction = String(fractionalUs).padStart(6, '0').replace(/0+$/, '') || '0';
  const secondsText = String(totalSeconds % 60).padStart(2, '0') + '.' + fraction;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${secondsText}`;
  }
  return `${minutes}:${secondsText}`;
}

export function parseTimeInput(input: string): number | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const parts = trimmed.split(':');
  // Consume every decimal component. Prefix parsing can silently select a
  // different trim point for malformed suffixes or decimal commas.
  if (parts.length > 3 || parts.some((part) => !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(part)))
    return null;
  const value = parts.reduce((seconds, part) => seconds * 60 + Number(part), 0);
  return Number.isFinite(value) ? value : null;
}

export function clampToStep(value: number): number {
  return Number((Math.round(value / TRIM_STEP) * TRIM_STEP).toFixed(2));
}
