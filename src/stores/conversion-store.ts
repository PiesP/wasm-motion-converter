// SPDX-License-Identifier: MIT
// Copyright (c) 2025-2026 PiesP

/**
 * Conversion Store
 *
 * Unified reactive state for the active conversion session. Consolidates
 * the former `conversion-error-store`, `conversion-progress-store`,
 * `conversion-result-store`, and `conversion-media-store` into a single
 * module to keep related signals colocated and reduce import churn.
 *
 * `conversion-settings-store` remains separate because it owns localStorage
 * persistence, and that concern is orthogonal to transient runtime state.
 */

import type { AppState } from '@t/app-types';
import type { ConversionResult, ErrorContext, VideoMetadata } from '@t/conversion-types';
import { createSignal } from 'solid-js';

// ---------------------------------------------------------------------------
// App-level state
// ---------------------------------------------------------------------------

export const [appState, setAppState] = createSignal<AppState>('idle');
export const [environmentSupported, setEnvironmentSupported] = createSignal<boolean>(true);

/** Update the app state synchronously when it has changed. */
export function transitionToState(newState: AppState): void {
  if (appState() === newState) return;
  setAppState(newState);
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export const [errorMessage, setErrorMessage] = createSignal<string | null>(null);
export const [errorContext, setErrorContext] = createSignal<ErrorContext | null>(null);

// ---------------------------------------------------------------------------
// Progress
// ---------------------------------------------------------------------------

export const [conversionProgress, setConversionProgress] = createSignal<number>(0);
export const [conversionOutputSizeWarning, setConversionOutputSizeWarning] = createSignal(false);
export const [conversionStatusMessage, setConversionStatusMessage] = createSignal<string>('');
export const [outputFrames, setOutputFrames] = createSignal<number | undefined>(undefined);
const [, setCurrentFrame] = createSignal<number | undefined>(undefined);
const [, setTotalFrames] = createSignal<number | undefined>(undefined);

export { setCurrentFrame, setTotalFrames };

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

export const [conversionResults, setConversionResults] = createSignal<ConversionResult[]>([]);

// ---------------------------------------------------------------------------
// Media (input file / metadata / preview URL)
// ---------------------------------------------------------------------------

export const [inputFile, setInputFile] = createSignal<File | null>(null);

export const [videoMetadata, setVideoMetadata] = createSignal<VideoMetadata | null>(null);
const [videoPreviewUrl, updateVideoPreviewUrl] = createSignal<string | null>(null);
export { videoPreviewUrl };

export function setVideoPreviewUrl(url: string | null): void {
  const previous = videoPreviewUrl();
  if (previous === url) return;
  updateVideoPreviewUrl(url);
  // Preview elements clear their media source in Solid cleanup. The caller
  // may still be in a batch, so revoke after its reactive updates finish.
  if (previous) queueMicrotask(() => URL.revokeObjectURL(previous));
}
