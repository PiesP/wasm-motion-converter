// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import {
  estimatedOutputFrames,
  conversionAdvice,
} from '@hooks/conversion-handlers/conversion-planning';
import type { Clip } from '@services/clip-analysis';
import { conversionSettings, setConversionSettings } from '@stores/conversion-settings-store';
import { inputFile, videoMetadata } from '@stores/conversion-store';
import { MANUAL_FRAME_RATES, withManualFps } from '@utils/frame-rate';
import { secondsToMicroseconds } from '@utils/trim-time';
import { createEffect, createSignal, on, onCleanup } from 'solid-js';

type Result =
  | { kind: 'loops'; ends: number[]; end: number; start: number }
  | { kind: 'rate'; rate: number; delta: number; partial: boolean }
  | { kind: 'none' | 'failed' };
type Work = (
  clip: Clip,
  api: typeof import('@services/clip-analysis')
) => Promise<Result | number | null>;

export function useClipAnalysis(
  busy: () => boolean,
  prepare: () => boolean,
  tabGif: () => boolean
) {
  const [result, setResult] = createSignal<Result>();
  const [candidateEnd, setCandidateEnd] = createSignal<number>();
  const [progress, setProgress] = createSignal<number>();
  let controller: AbortController | undefined;
  let pending: Promise<number | null> | undefined;
  let generation = 0;

  function cancel() {
    ++generation;
    controller?.abort();
    setCandidateEnd(undefined);
    setResult(undefined);
    setProgress(undefined);
  }
  createEffect(
    on([inputFile, videoMetadata, conversionSettings, busy, tabGif], cancel, { defer: true })
  );
  onCleanup(cancel);

  // Native decode teardown can be asynchronous. Queue a replacement behind
  // the previous owner's final release, including when Stop was already pressed.
  function beforeConversion(action: () => void) {
    cancel();
    const ticket = generation;
    if (!pending) action();
    else
      void pending.then(() => {
        if (ticket === generation) action();
      });
  }

  function run(work: Work, external?: AbortSignal) {
    cancel();
    const file = inputFile();
    const metadata = videoMetadata();
    const settings = conversionSettings();
    if (!file || !metadata || busy() || external?.aborted) return Promise.resolve(null);
    const ticket = generation;
    const previous = pending;
    const owner = new AbortController();
    controller = owner;
    const stop = () => owner.abort();
    external?.addEventListener('abort', stop, { once: true });
    const timer = setTimeout(stop, 15_000);
    const current = () =>
      generation === ticket &&
      file === inputFile() &&
      metadata === videoMetadata() &&
      settings === conversionSettings() &&
      !busy() &&
      !external?.aborted;
    setProgress(0);
    pending = (async () => {
      try {
        await previous;
        owner.signal.throwIfAborted();
        const api = await import('@services/clip-analysis');
        owner.signal.throwIfAborted();
        const value = await work(
          {
            file,
            metadata,
            signal: owner.signal,
            start: secondsToMicroseconds(settings.trimStart),
            end: secondsToMicroseconds(settings.trimEnd || metadata.duration),
            progress: (percent) => {
              if (current()) setProgress(percent);
            },
          },
          api
        );
        owner.signal.throwIfAborted();
        if (!current()) return null;
        if (typeof value === 'number' || value === null) return value;
        setResult(value);
      } catch {
        if (current() && !external) setResult({ kind: 'failed' });
      } finally {
        clearTimeout(timer);
        external?.removeEventListener('abort', stop);
        if (controller === owner) {
          controller = undefined;
          pending = undefined;
          setProgress(undefined);
        }
      }
      return null;
    })();
    return pending;
  }
  function stepFrame(boundary: 'start' | 'end', direction: 1 | -1, signal: AbortSignal) {
    return run((clip, api) => api.stepEndpoint(clip, boundary, direction), signal);
  }
  function findLoop() {
    if (!prepare()) return;
    void run(async (clip, api) => ({
      kind: 'loops',
      start: clip.start,
      ...(await api.searchLoops(clip)),
    }));
  }
  function suggest() {
    if (!prepare()) return;
    const settings = conversionSettings();
    void run(async (clip, api) => {
      const { rate, partial } = await api.analyzeRate(clip, MANUAL_FRAME_RATES[settings.format]);
      if (!rate) return { kind: 'none' };
      const proposed = withManualFps(settings, rate);
      const before = estimatedOutputFrames(clip.metadata, settings);
      const after = estimatedOutputFrames(clip.metadata, proposed);
      if (!before || !after || conversionAdvice(clip.metadata, proposed, tabGif()))
        return { kind: 'none' };
      return { kind: 'rate', rate, partial, delta: after - before };
    });
  }
  function apply() {
    const value = result();
    const end = candidateEnd();
    if (!value || !prepare() || value !== result()) return;
    if (value.kind === 'loops' && end !== undefined)
      setConversionSettings({ ...conversionSettings(), trimEnd: end });
    if (value.kind === 'rate')
      setConversionSettings(withManualFps(conversionSettings(), value.rate));
    cancel();
  }
  return {
    cancel,
    progress,
    stepFrame,
    result,
    candidateEnd,
    setCandidateEnd,
    findLoop,
    suggest,
    apply,
    beforeConversion,
  };
}
