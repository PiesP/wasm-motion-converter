// SPDX-License-Identifier: MIT
// Copyright (c) 2025-2026 PiesP

/**
 * Test Helpers for AI-driven browser testing.
 *
 * Exposed as `globalThis.__TEST_HELPERS__` in dev mode only.
 * Provides programmatic access to app state and file injection,
 * avoiding OS file-dialog barriers in automated testing.
 *
 * ## Quick start (in browser_console eval):
 * ```js
 * import('./src/test-helpers').then(m => m.attachTestHelpers())
 * __TEST_HELPERS__.injectFile(new File(['x'], 't.mp4', {type:'video/mp4'}), {w:640,h:480,d:5,c:'h264',f:30})
 * ```
 *
 * ## AI agent workflow:
 * 1. `browser_navigate('http://127.0.0.1:5173/')` — load app
 * 2. eval `import('./src/test-helpers').then(m => m.attachTestHelpers())`
 * 3. eval `__TEST_HELPERS__.getAppState()` → assert `'idle'`
 * 4. eval `__TEST_HELPERS__.injectFile(...)` — inject test video
 * 5. `browser_snapshot` — verify `video-metadata` visible
 * 6. `browser_click` on settings → eval `__TEST_HELPERS__.getSettings()` → assert
 * 7. `browser_click` convert → poll `__TEST_HELPERS__.getProgress()` or `waitFor('done')`
 * 8. `browser_snapshot` — verify `download-result-button`, `result-image`
 * 9. eval `__TEST_HELPERS__.resetApp()` — clean up, repeat
 */

import { schedulerPostTask } from '@piesp/browser-core/util';
import { getLastConversionProfileReport } from '@services/conversion-profile-store';
import type { ConversionProfileReport } from '@services/conversion-profiler';
import type { OwnedVp8Stats } from '@services/owned-vp8-core';
import { confirmDialog } from '@stores/confirmation-store';
import {
  conversionSettings,
  DEFAULT_CONVERSION_SETTINGS,
  setConversionSettings,
} from '@stores/conversion-settings-store';
import {
  appState,
  conversionProgress,
  conversionResults,
  errorMessage,
  inputFile,
  setAppState,
  setConversionResults,
  setErrorContext,
  setErrorMessage,
  setInputFile,
  setVideoMetadata,
  setVideoPreviewUrl,
  videoMetadata,
} from '@stores/conversion-store';
import type { AppState as AppStateType } from '@t/app-types';
import type { ConversionFormat, VideoMetadata } from '@t/conversion-types';

// ─── Type for the exposed API ──────────────────────────────────────────────

export interface TestHelpers {
  // ── White-box: direct state access (for setup / injection) ──

  /** Current app state ('idle' | 'analyzing' | 'converting' | 'cancelling' | 'done' | 'error') */
  getAppState(): AppStateType;

  /** Current conversion progress (0-100) */
  getProgress(): number;

  /** Current conversion settings */
  getSettings(): ReturnType<typeof conversionSettings>;

  /** Selected input file info, or null */
  getInputFile(): { name: string; size: number; type: string } | null;

  /** Video metadata, or null */
  getMetadata(): VideoMetadata | null;

  /** Active error message, or null */
  getError(): string | null;

  /** Inject a video File directly into the app store (bypasses file dialog) */
  injectFile(file: File, metadata?: VideoMetadata): Promise<void>;

  /** Reset the entire app to idle state */
  resetApp(): void;

  // ── Black-box: DOM-based assertions (user-perspective verification) ──

  /** Whether the convert button is enabled (file loaded & not busy) */
  isConvertButtonEnabled(): boolean;

  /** Whether the result section is visible (conversion complete) */
  isResultVisible(): boolean;

  /** Whether the error display is visible */
  isErrorVisible(): boolean;

  /** Whether the memory warning banner is visible */
  isMemoryWarningVisible(): boolean;

  /** Text content of the visible status/progress region, or null */
  getVisibleStatusText(): string | null;

  /** Result stats visible in the UI, or null if not in done state */
  getVisibleResultStats(): {
    originalSize: string;
    outputSize: string;
    format: string;
    quality: string;
    scale: string;
  } | null;

  /**
   * Get the raw result blob info for the most recent conversion.
   * Returns size and MIME type, or null if no result available.
   */
  getResultBlob(): { size: number; type: string } | null;

  /**
   * Get result file info (size, mime type).
   * Note: Magic byte validation is done asynchronously in the conversion pipeline
   * (use-perform-conversion.ts). For sync helpers, use getResultValidationAsync.
   */
  getResultValidation(): {
    sizeBytes: number;
    mimeType: string;
    width?: number;
    height?: number;
  } | null;

  // ── DOM query helpers ──

  /** Query DOM element by data-testid attribute */
  queryTestId(testId: string): Element | null;

  /** Query all DOM elements by data-testid attribute */
  queryAllTestIds(testId: string): NodeListOf<Element>;

  /** Read data-progress from the progress bar element (0-100) */
  readProgressFromDOM(): number | null;

  /** Wait for a condition to be true, polling every `intervalMs` (max `timeoutMs`) */
  waitFor(
    condition: () => boolean,
    options?: { timeoutMs?: number; intervalMs?: number }
  ): Promise<boolean>;

  /** Wait for conversion to complete (format-aware default timeout) */
  waitForConvert(
    format: ConversionFormat,
    options?: { timeoutMs?: number; intervalMs?: number }
  ): Promise<boolean>;

  /** Auto-confirm any pending confirmation dialog (for testing) */
  autoConfirm(): void;

  // ── Profiler: per-phase timing and memory metrics ──

  /**
   * Get the structured profile report from the last conversion.
   * Returns null if no conversion has been run yet.
   * Available in dev mode only.
   */
  getConversionProfile(): ConversionProfileReport | null;

  /** Compiled owned VP8 kernel checks that do not require VideoDecoder or the UI pipeline. */
  encodeOwnedVp8Fixture(request: OwnedVp8FixtureRequest): Promise<OwnedVp8FixtureResult>;
  cancelOwnedVp8AfterStep(request: OwnedVp8FixtureRequest): Promise<OwnedVp8CancellationResult>;
}

export interface OwnedVp8FixtureRequest {
  width: number;
  height: number;
  quality: 60 | 75 | 85;
  seed: number;
  repeats?: number;
}

export interface OwnedVp8FixtureResult {
  rawFrames: number[][];
  stats: OwnedVp8Stats[];
  releases: number;
}

export interface OwnedVp8CancellationResult {
  moduleSha256: string;
  abiVersion: number;
  realSteps: number;
  observedAnalysisSteps: number;
  cancellationStage: number;
  analyzedMacroblocks: number;
  totalMacroblocks: number;
  hostTaskRan: boolean;
  cancellationTaskKind: 'scheduler-user-blocking' | 'timer-fallback';
  taskObservedActive: boolean;
  outputPublished: boolean;
  errorName: string;
  releases: number;
}

// ─── Helper implementations ─────────────────────────────────────────────────

const DEFAULT_WAIT_TIMEOUT = 30_000;
const DEFAULT_WAIT_INTERVAL = 200;
const FORMAT_WAIT_TIMEOUTS: Record<string, number> = {
  gif: 120_000,
  webp: 90_000,
};

/** Auto-confirm any pending confirmation dialog (for testing). */
const autoConfirm = (): void => {
  confirmDialog();
};

const injectFile = async (file: File, metadata?: VideoMetadata): Promise<void> => {
  setInputFile(file);
  const previewUrl = URL.createObjectURL(file);
  setVideoPreviewUrl(previewUrl);

  if (metadata) {
    setVideoMetadata(metadata);
  }

  // Ensure app is in idle state so convert button becomes enabled.
  // Without this, injectFile alone does not transition state from a previous
  // conversion/error, leaving the button disabled.
  setAppState('idle');
};

const resetApp = (): void => {
  setAppState('idle');
  setInputFile(null);
  setVideoMetadata(null);
  setVideoPreviewUrl(null);
  setConversionResults([]);
  setErrorMessage(null);
  setErrorContext(null);
  setConversionSettings({ ...DEFAULT_CONVERSION_SETTINGS });
};

const getInputFile = (): { name: string; size: number; type: string } | null => {
  const f = inputFile();
  if (!f) return null;
  return { name: f.name, size: f.size, type: f.type };
};

const queryTestId = (testId: string): Element | null =>
  document.querySelector(`[data-testid="${testId}"]`);

const queryAllTestIds = (testId: string): NodeListOf<Element> =>
  document.querySelectorAll(`[data-testid="${testId}"]`);

const readProgressFromDOM = (): number | null => {
  const el = document.querySelector('[data-progress]');
  if (!el) return null;
  const val = el.getAttribute('data-progress');
  if (val === null) return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
};

const waitFor = (
  condition: () => boolean,
  options?: { timeoutMs?: number | undefined; intervalMs?: number | undefined }
): Promise<boolean> => {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_WAIT_TIMEOUT;
  const intervalMs = options?.intervalMs ?? DEFAULT_WAIT_INTERVAL;
  const startTime = Date.now();

  return new Promise((resolve) => {
    const check = (): void => {
      if (condition()) {
        resolve(true);
        return;
      }
      if (Date.now() - startTime >= timeoutMs) {
        resolve(false);
        return;
      }
      setTimeout(check, intervalMs);
    };
    check();
  });
};

const waitForConvert = (
  format: ConversionFormat,
  options?: { timeoutMs?: number; intervalMs?: number }
): Promise<boolean> => {
  const defaultTimeout = FORMAT_WAIT_TIMEOUTS[format] ?? 120_000;
  return waitFor(() => isResultVisible() || isErrorVisible(), {
    timeoutMs: options?.timeoutMs ?? defaultTimeout,
    intervalMs: options?.intervalMs,
  });
};

// ─── Black-box verification helpers ──

const isConvertButtonEnabled = (): boolean => {
  const btn = document.querySelector('[data-testid="convert-button"]') as HTMLButtonElement | null;
  return btn !== null && !btn.disabled;
};

const isResultVisible = (): boolean => {
  return document.querySelector('[data-testid="result-section"]') !== null;
};

const isErrorVisible = (): boolean => {
  return document.querySelector('[data-testid="error-display"]') !== null;
};

const isMemoryWarningVisible = (): boolean => {
  return document.querySelector('[data-testid="memory-warning"]') !== null;
};

const getVisibleStatusText = (): string | null => {
  const el = document.querySelector('[data-testid="conversion-progress"]');
  if (!el) return null;
  return el.textContent?.trim() ?? null;
};

const getVisibleResultStats = (): {
  originalSize: string;
  outputSize: string;
  format: string;
  quality: string;
  scale: string;
} | null => {
  const section = document.querySelector('[data-testid="result-section"]');
  if (!section) return null;
  const originalEl = section.querySelector('[data-result-original-size]');
  const outputEl = section.querySelector('[data-result-output-size]');
  const formatEl = section.querySelector('[data-result-format]');
  const qualityEl = section.querySelector('[data-result-quality]');
  const scaleEl = section.querySelector('[data-result-scale]');
  if (!originalEl || !outputEl || !formatEl || !qualityEl || !scaleEl) return null;
  return {
    originalSize: originalEl.textContent?.trim() ?? '',
    outputSize: outputEl.textContent?.trim() ?? '',
    format: formatEl.textContent?.trim() ?? '',
    quality: qualityEl.textContent?.trim() ?? '',
    scale: scaleEl.textContent?.trim() ?? '',
  };
};

// ─── New: Result blob access for validation ──

const getResultBlob = (): { size: number; type: string } | null => {
  const results = conversionResults();
  if (results.length === 0) return null;
  const latest = results[0];
  if (!latest) return null;
  return { size: latest.outputBlob.size, type: latest.outputBlob.type };
};

/**
 * Get result file info (size, mime type).
 * Note: Magic byte validation requires async blob reading.
 * The conversion pipeline already validates output in use-perform-conversion.ts.
 */
const getResultValidation = (): {
  sizeBytes: number;
  mimeType: string;
  width?: number;
  height?: number;
} | null => {
  const results = conversionResults();
  if (results.length === 0) return null;
  const latest = results[0];
  if (!latest) return null;
  const blob = latest.outputBlob;
  const sizeBytes = blob.size;
  const mimeType = blob.type;

  // Note: Magic byte validation requires async blob reading (blob.slice().arrayBuffer()).
  // Use getResultValidationAsync for actual validation, or check the download manually.
  // For synchronous helpers, we skip magic validation — the conversion pipeline already
  // validates output in use-perform-conversion.ts (line ~274).

  return {
    sizeBytes,
    mimeType,
  };
};

function ownedVp8Pixels(
  request: OwnedVp8FixtureRequest,
  maxWidth = 64,
  maxHeight = 64
): Uint8Array {
  const { width, height, seed } = request;
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > maxWidth ||
    height > maxHeight ||
    !Number.isInteger(seed) ||
    seed < 0 ||
    seed > 255
  ) {
    throw new Error('Invalid owned VP8 test fixture');
  }
  const pixels = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const at = (y * width + x) * 4;
      pixels[at] = (x * 31 + y * 17 + seed) & 255;
      pixels[at + 1] = (x * 7 + y * 43 + seed * 3) & 255;
      pixels[at + 2] = (x * 53 + y * 11 + seed * 5) & 255;
      pixels[at + 3] = 255;
    }
  }
  return pixels;
}

function ownedVp8Accounting(): {
  accounting: {
    assertModuleLoad(bytes: number): void;
    reserve(linearCapacityBytes: number, hostOutputCopyBytes: number): void;
    observe(actualCapacityBytes: number): void;
    release(): void;
  };
  releases(): number;
} {
  let releaseCount = 0;
  return {
    accounting: {
      assertModuleLoad: () => undefined,
      reserve: () => undefined,
      observe: () => undefined,
      release: () => {
        releaseCount++;
      },
    },
    releases: () => releaseCount,
  };
}

function ownedVp8Settings(request: OwnedVp8FixtureRequest, sourceBytes: number) {
  return {
    width: request.width,
    height: request.height,
    stride: request.width * 4,
    layout: 0,
    quality: request.quality,
    outputLimit: 96 * 1024 * 1024,
    externalLiveBytes: sourceBytes,
    retainedOutputBytes: 0,
  };
}

const encodeOwnedVp8Fixture = async (
  request: OwnedVp8FixtureRequest
): Promise<OwnedVp8FixtureResult> => {
  const pixels = ownedVp8Pixels(request);
  const repeats = request.repeats ?? 1;
  if (!Number.isInteger(repeats) || repeats < 1 || repeats > 2)
    throw new Error('Invalid owned VP8 test repeat count');
  const { createOwnedVp8Encoder } = await import('@services/owned-vp8-core');
  const ledger = ownedVp8Accounting();
  const encoder = await createOwnedVp8Encoder({ accounting: ledger.accounting });
  const rawFrames: number[][] = [];
  const stats: OwnedVp8Stats[] = [];
  try {
    for (let i = 0; i < repeats; i++) {
      stats.push(
        await encoder.encode(pixels, ownedVp8Settings(request, pixels.byteLength), (raw) => {
          // Copy while the SDK still owns the output lease.
          rawFrames.push(Array.from(raw));
        })
      );
    }
  } finally {
    encoder.retire();
  }
  return { rawFrames, stats, releases: ledger.releases() };
};

const cancelOwnedVp8AfterStep = async (
  request: OwnedVp8FixtureRequest
): Promise<OwnedVp8CancellationResult> => {
  const pixels = ownedVp8Pixels(request, 512, 384);
  const sdk = await import('@services/owned-vp8-core');
  const assetUrl = new URL('../crates/owned-vp8/owned-vp8.wasm', import.meta.url);
  // This functional probe compiles fresh code; require an entity response for
  // network MIME/hash evidence rather than a conditional-cache metadata event.
  const response = await fetch(assetUrl, {
    redirect: 'error',
    credentials: 'same-origin',
    cache: 'no-store',
  });
  if (
    !response.ok ||
    response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/wasm'
  )
    throw new Error('Owned VP8 test module response is invalid');
  const bytes = new Uint8Array(await response.arrayBuffer());
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const moduleSha256 = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('');
  const module = await WebAssembly.compile(bytes as BufferSource);
  if (WebAssembly.Module.imports(module).length !== 0)
    throw new Error('Owned VP8 test module unexpectedly imports a runtime');
  const instance = new WebAssembly.Instance(module, {});
  const api = instance.exports as unknown as {
    memory: WebAssembly.Memory;
    vp8_v2_abi_version(): number;
    vp8_v2_response_ptr(): number;
    vp8_v2_step(generation: number, frame: number): number;
    vp8_v2_step_batch?(generation: number, frame: number, maxSteps: number): number;
    vp8_v2_last_batch_steps?(): number;
  };
  const abiVersion = api.vp8_v2_abi_version();
  const controller = new AbortController();
  let realSteps = 0;
  let observedAnalysisSteps = 0;
  let cancellationStage = -1;
  let analyzedMacroblocks = 0;
  let totalMacroblocks = 0;
  let hostTaskRan = false;
  let taskObservedActive = false;
  let outputPublished = false;
  let encodingActive = false;
  const taskController = new AbortController();
  const cancellationTaskKind =
    typeof globalThis.scheduler !== 'undefined' &&
    typeof globalThis.scheduler.postTask === 'function'
      ? 'scheduler-user-blocking'
      : 'timer-fallback';
  let cancelTask: Promise<void> | undefined;
  let cancelTaskError: unknown;
  const readResponse = (generation: number, frame: number) => {
    const buffer = api.memory.buffer;
    const pointer = api.vp8_v2_response_ptr();
    if (!Number.isSafeInteger(pointer) || pointer <= 0 || pointer + 96 > buffer.byteLength)
      throw new Error('Owned VP8 test response lies outside linear memory');
    const words = new DataView(buffer, pointer, 96);
    const word = (index: number): number => words.getUint32(index * 4, true);
    const stage = word(12);
    const done = word(13);
    const total = word(14);
    if (
      word(0) !== 2 ||
      ![10, 11].includes(word(1)) ||
      word(2) > 6 ||
      word(3) !== generation ||
      word(4) !== frame ||
      word(9) !== buffer.byteLength ||
      // Initialize, Color, Classify and optional SourceActivity can precede Analyze.
      ![0, 1, 18, 62, 2].includes(stage) ||
      total === 0 ||
      done > total ||
      ([18, 62, 2].includes(stage) && total !== word(17)) ||
      [20, 21, 22, 23].some((index) => word(index) !== 0)
    )
      throw new Error('Owned VP8 test response is inconsistent');
    return { stage, done, total };
  };
  // WASM export properties are immutable; copy values before wrapping one real call.
  let lastStepUsedBatch = false;
  const wrappedExports = {
    ...instance.exports,
    vp8_v2_step(generation: number, frame: number): number {
      lastStepUsedBatch = false;
      const before = cancelTask === undefined ? readResponse(generation, frame) : undefined;
      const status = api.vp8_v2_step(generation, frame);
      realSteps++;
      if (before?.stage === 2 && cancelTask === undefined) {
        const after = readResponse(generation, frame);
        if (status !== 10 || after.stage !== 2 || after.done !== before.done + 1)
          throw new Error('Owned VP8 Analyze step did not complete one macroblock');
        observedAnalysisSteps++;
        cancellationStage = before.stage;
        analyzedMacroblocks = after.done;
        totalMacroblocks = after.total;
        cancelTask = schedulerPostTask(
          () => {
            hostTaskRan = true;
            taskObservedActive = encodingActive;
            controller.abort('host task after a compiled VP8 Analyze step');
          },
          { priority: 'user-blocking', signal: taskController.signal }
        ).catch((error: unknown) => {
          if (!taskController.signal.aborted) cancelTaskError = error;
        });
      }
      return status;
    },
    vp8_v2_step_batch(generation: number, frame: number, maxSteps: number): number {
      if (cancelTask === undefined) {
        lastStepUsedBatch = false;
        return wrappedExports.vp8_v2_step(generation, frame);
      }
      lastStepUsedBatch = true;
      const status = api.vp8_v2_step_batch!(generation, frame, maxSteps);
      realSteps +=
        typeof api.vp8_v2_last_batch_steps === 'function'
          ? Math.max(1, api.vp8_v2_last_batch_steps())
          : 1;
      return status;
    },
    vp8_v2_last_batch_steps(): number {
      return lastStepUsedBatch && typeof api.vp8_v2_last_batch_steps === 'function'
        ? api.vp8_v2_last_batch_steps()
        : 1;
    },
  };
  const wrappedInstance = new Proxy(instance, {
    get(target, property, receiver) {
      return property === 'exports' ? wrappedExports : Reflect.get(target, property, receiver);
    },
  });
  const ledger = ownedVp8Accounting();
  const initialCapacity = api.memory.buffer.byteLength;
  ledger.accounting.reserve(initialCapacity, 0);
  const encoder = new sdk.OwnedVp8Encoder(
    wrappedInstance,
    { signal: controller.signal, accounting: ledger.accounting },
    initialCapacity
  );
  let errorName = '';
  encodingActive = true;
  try {
    await encoder.encode(pixels, ownedVp8Settings(request, pixels.byteLength), () => {
      outputPublished = true;
    });
  } catch (error) {
    if (!(error instanceof sdk.OwnedVp8CancelledError)) throw error;
    errorName = error.name;
  } finally {
    encodingActive = false;
    taskController.abort();
    await cancelTask;
    encoder.retire();
  }
  if (
    realSteps < 1 ||
    observedAnalysisSteps < 1 ||
    cancellationStage !== 2 ||
    analyzedMacroblocks < 1 ||
    analyzedMacroblocks > totalMacroblocks ||
    !hostTaskRan ||
    !taskObservedActive ||
    outputPublished ||
    !errorName ||
    cancelTaskError !== undefined
  )
    throw new Error(
      `Owned VP8 host-task cancellation did not interrupt active compiled work: ${JSON.stringify({ realSteps, observedAnalysisSteps, cancellationStage, analyzedMacroblocks, totalMacroblocks, cancellationTaskKind, hostTaskRan, taskObservedActive, outputPublished, errorName, cancelTaskError: String(cancelTaskError) })}`
    );
  return {
    moduleSha256,
    abiVersion,
    realSteps,
    observedAnalysisSteps,
    cancellationStage,
    analyzedMacroblocks,
    totalMacroblocks,
    hostTaskRan,
    cancellationTaskKind,
    taskObservedActive,
    outputPublished,
    errorName,
    releases: ledger.releases(),
  };
};

// ─── Create and attach ──────────────────────────────────────────────────────

const testHelpers: TestHelpers = {
  // White-box
  getAppState: () => appState(),
  getProgress: () => conversionProgress(),
  getSettings: () => ({ ...conversionSettings() }),
  getInputFile,
  getMetadata: () => videoMetadata(),
  getError: () => errorMessage(),
  injectFile,
  resetApp,
  // Black-box
  isConvertButtonEnabled,
  isResultVisible,
  isErrorVisible,
  isMemoryWarningVisible,
  getVisibleStatusText,
  getVisibleResultStats,
  // New result validation
  getResultBlob,
  getResultValidation,
  // DOM queries
  queryTestId,
  queryAllTestIds,
  readProgressFromDOM,
  waitFor,
  waitForConvert,
  // Test flow helpers
  autoConfirm,
  // Profiler
  getConversionProfile: getLastConversionProfileReport,
  encodeOwnedVp8Fixture,
  cancelOwnedVp8AfterStep,
};

export function attachTestHelpers(): void {
  (globalThis as Record<string, unknown>).__TEST_HELPERS__ = testHelpers;
}
