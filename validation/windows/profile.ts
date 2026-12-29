// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { gzipSync } from 'node:zlib';

import type {
  APIResponse,
  Browser,
  BrowserContext,
  Download,
  Page,
  Request as PlaywrightRequest,
} from '@playwright/test';

import { pagesFileUrl } from '../../scripts/test/pages-file-url.ts';
import { readRegularFile } from '../../scripts/test/regular-file.ts';
import {
  RETIRED_WEBP_CALLERS,
  RETIRED_WEBP_EXECUTABLES,
  RETIRED_WEBP_SHIM,
} from '../../scripts/test/retired-webp-assets.ts';
import { exerciseAnalysisRecovery, exerciseWorkerRecovery } from './analysis-worker-recovery.ts';
import { readBuild, runAppUpdate } from './app-update.ts';
import {
  installCancellationInspector,
  readCancellationInspector,
} from './cancellation-inspector.ts';
import { assertGifPlayback, collectGifPlayback, parseGifDelaysCs } from './gif-playback.ts';
import { armGifNativeInitProbe } from './helpers/gif-native-init-probe.ts';
import { exerciseOwnedDemuxServiceMeasurement } from './helpers/owned-demux-measurement.ts';
import { exerciseOwnedDemuxProduct } from './helpers/owned-demux-product.ts';
import { runOwnedVp8NativeProbe } from './helpers/owned-vp8-probe.ts';
import {
  exerciseOwnedVp8OwnerRetention,
  exerciseOwnedVp8Product,
  exerciseOwnedVp8V8PixelInputs,
} from './helpers/owned-vp8-product.ts';
import { withVp8WindowsEnvironment } from './helpers/vp8-windows-environment.ts';
import {
  LARGE_CONTAINER_RECIPES,
  largeContainerRanges,
  withLargeContainer,
} from './large-container-trim.ts';
import {
  inspectLargeMp4Download,
  type LargeTrimRange,
  LARGE_MP4_RANGES,
  LARGE_MP4_RECIPE,
  selectLargeMp4Range,
  withLargeMp4,
} from './large-mp4-trim.ts';
import {
  assertUsefulOutput,
  classifyWasmWarmCache,
  choose as chooseMotionOption,
  exerciseMotionSignature,
  installMotionObserver,
  measure as measureMotion,
  measureFallback,
  MOTION_PRIMARY_FIXTURE,
  MOTION_SIGNATURE_RECOVERY_SCENARIO,
  MOTION_SIGNATURE_SCENARIO,
  MOTION_SMALL_FIXTURE,
  type MotionDiagnostic,
  type MotionWorkload,
  type MotionWasmAsset,
} from './motion-signature.ts';
import { makeMp4BudgetFixture } from './mp4-budget-fixture.ts';
import {
  exerciseNarrowOutput,
  NARROW_CANCEL_FIXTURE,
  NARROW_OUTPUT_FIXTURE,
  NARROW_OUTPUT_SCENARIO,
} from './narrow-output.ts';
import { exerciseNativeTooltipZoom, exerciseNativeUi } from './native-ui.ts';
import {
  exerciseOfflineRecovery,
  type RemovalVerification,
  type RetirementOriginRequest,
  type RetirementOriginScope,
  type RetirementOriginSnapshot,
  runRecoveryBuilds,
} from './offline-recovery.ts';
import type { OutputContractCase } from './output-contract.ts';
import { compareAnimatedOutputExact, verifyAnimatedOutput } from './output-contract.ts';
import {
  exerciseOutputFinalization,
  OUTPUT_FINALIZATION_FIXTURE,
  OUTPUT_FINALIZATION_SCENARIO,
  OUTPUT_FINALIZATION_V2_FIXTURE,
  OUTPUT_FINALIZATION_V2_SCENARIO,
} from './output-finalization.ts';
import { exercisePreviewRetry, exerciseSelectionPreviewBaseline } from './selection-preview.ts';
import {
  observeFutureSettings,
  observeLanguagePreference,
  observeOlderTab,
  seedFutureSettings,
} from './settings-schema.ts';
import { exerciseTrimSubmission } from './trim-submission.ts';
import { exerciseWebpInitialization } from './webp-initialization.ts';
import {
  exerciseInvalidWorkerOptions,
  installAppWorkerObserver,
  installUnavailableWorkerObserver,
  readAppWorkerObservation,
  readMainThreadWebpObservation,
  readUnavailableWorkerObservation,
} from './worker-option-contract.ts';

export {
  installCancellationInspector,
  readCancellationInspector,
} from './cancellation-inspector.ts';

type Artifact = { kind: string; file: string; bytes: number; sha256: string };
type HeaderRule = { pattern: string; headers: Map<string, string> };
type AssetFailure = { path: string; mode: '404' | 'wrong-mime' | 'network' };
type PublicTarget = { url: string; sourceSha: string; deploymentId: string };
type PublicMetadata = {
  schemaVersion: number;
  sourceSha: string;
  treeSha: string;
  coreSha: string;
  branch: string;
  version: string;
  files: { path: string; size: number; sha256: string }[];
};
type OutputContractConfig = {
  schemaVersion: number;
  cases: OutputContractCase[];
  markers: Record<string, number[]>;
  pressureExpectations: Record<string, Partial<OutputContractCase['expected']>>;
};
type HttpStatusError = Error & { statusCode: number };
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertPublicMetadata(value: unknown): asserts value is PublicMetadata {
  assert(isRecord(value), 'Invalid public deployment metadata');
  assert(typeof value.schemaVersion === 'number');
  for (const key of ['sourceSha', 'treeSha', 'coreSha', 'branch', 'version'] as const)
    assert(typeof value[key] === 'string', `Invalid public metadata ${key}`);
  assert(Array.isArray(value.files), 'Invalid public metadata files');
  for (const file of value.files) {
    assert(isRecord(file), 'Invalid public metadata file');
    assert(typeof file.path === 'string');
    assert(typeof file.size === 'number');
    assert(typeof file.sha256 === 'string');
  }
}

function assertOutputContractConfig(value: unknown): asserts value is OutputContractConfig {
  assert(isRecord(value), 'Invalid output contract');
  assert(typeof value.schemaVersion === 'number');
  assert(Array.isArray(value.cases) && value.cases.length > 0);
  for (const contract of value.cases) {
    assert(isRecord(contract), 'Invalid output contract case');
    assert(typeof contract.id === 'string' && typeof contract.fixture === 'string');
    assert(contract.format === 'gif' || contract.format === 'webp');
    assert(
      contract.sourceRotationClockwise === undefined ||
        typeof contract.sourceRotationClockwise === 'number'
    );
    const settings = contract.settings;
    assert(isRecord(settings), 'Invalid output contract settings');
    assert(['low', 'medium', 'high'].includes(String(settings.quality)));
    assert(['0.5', '0.75', '1'].includes(String(settings.scale)));
    assert(typeof settings.trimStart === 'number' && typeof settings.trimEnd === 'number');
    assert(['off', 'low', 'medium', 'high', 'adaptive'].includes(String(settings.smartFrameSkip)));
    const expected = contract.expected;
    assert(isRecord(expected), 'Invalid output contract expectation');
    assert(typeof expected.width === 'number' && typeof expected.height === 'number');
    if (expected.frameCount != null) {
      assert(Number.isSafeInteger(expected.frameCount) && Number(expected.frameCount) > 0);
    }
    assert(
      Array.isArray(expected.markers) && expected.markers.every((item) => typeof item === 'string')
    );
    assert(
      Array.isArray(expected.durationsMs) &&
        expected.durationsMs.every((item) => typeof item === 'number')
    );
    assert(typeof expected.durationToleranceMs === 'number');
    assert(typeof expected.maxColorDistance === 'number');
    if (expected.corners !== undefined) {
      assert(isRecord(expected.corners));
      for (const corner of ['topLeft', 'topRight', 'bottomLeft', 'bottomRight'])
        assert(typeof expected.corners[corner] === 'string');
    }
  }
  assert(isRecord(value.markers), 'Invalid output contract markers');
  for (const marker of Object.values(value.markers))
    assert(Array.isArray(marker) && marker.every((item) => typeof item === 'number'));
  assert(isRecord(value.pressureExpectations), 'Invalid output contract pressure expectations');
  for (const expectation of Object.values(value.pressureExpectations)) {
    assert(isRecord(expectation));
    for (const [key, entry] of Object.entries(expectation)) {
      assert(
        [
          'width',
          'height',
          'markers',
          'corners',
          'durationsMs',
          'durationToleranceMs',
          'maxColorDistance',
        ].includes(key)
      );
      if (key === 'markers')
        assert(Array.isArray(entry) && entry.every((item) => typeof item === 'string'));
      else if (key === 'durationsMs')
        assert(Array.isArray(entry) && entry.every((item) => typeof item === 'number'));
      else if (key === 'corners') {
        assert(isRecord(entry));
        for (const corner of ['topLeft', 'topRight', 'bottomLeft', 'bottomRight'])
          assert(typeof entry[corner] === 'string');
      } else assert(typeof entry === 'number');
    }
  }
}
function httpStatusError(message: string, statusCode: number): HttpStatusError {
  return Object.assign(new Error(message), { statusCode });
}
type AnalysisObservation = {
  state: string;
  busy: string | null | undefined;
  ariaValueNow: string | null;
  dataProgress: string | null;
  cancelLabel: string | null;
  cancelTitle: string | null;
  diagnosticsCount: number | undefined;
  visibleZero: boolean;
};
type PressureProbe = {
  nativeDecoded: number;
  submittedWebp: number;
  terminal: {
    decodedFrames: number;
    selectedFrames: number;
    encodedFrames: number;
    emittedFrames: number;
  } | null;
  startRatios: number[];
  reset: () => void;
};
declare global {
  interface Navigator {
    readonly deviceMemory?: number;
  }
  var __wmcAnalysisInspector:
    | { observer: MutationObserver; observations: AnalysisObservation[] }
    | undefined;
  var __wmcPressureProbe: PressureProbe;
  var __wmcPublicViolations: string[];
  var __wmcWorkerConstructionAttempts: number;
}

const PROFILE_ID = 'wmc-media';
const SMALL_FIXTURE = 'public/test-video-ci-h264.mp4';
const MATROSKA_METADATA_FIXTURE = 'public/test-video-matroska-metadata.mkv';
const CANCELLATION_FIXTURE = 'public/test-video-ci-high-motion-120fps.mp4';
const OUTPUT_CONTRACT = 'validation/windows/output-contract.json';
const PUBLIC_TARGET = 'validation/windows/public-target.json';
const CONVERSION_TIMEOUT_MS = 120_000;
const CANCELLATION_TIMEOUT_MS = 180_000;
const ZOOM_PROFILE_PREFIX = 'wmc-zoom-chrome-';

const MIME_TYPES = new Map([
  ['.css', 'text/css; charset=utf-8'],
  ['.gif', 'image/gif'],
  ['.html', 'text/html; charset=utf-8'],
  ['.ico', 'image/x-icon'],
  ['.jpeg', 'image/jpeg'],
  ['.jpg', 'image/jpeg'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.map', 'application/json; charset=utf-8'],
  ['.mp4', 'video/mp4'],
  ['.png', 'image/png'],
  ['.svg', 'image/svg+xml; charset=utf-8'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.wasm', 'application/wasm'],
  ['.webmanifest', 'application/manifest+json; charset=utf-8'],
  ['.webp', 'image/webp'],
  ['.xml', 'application/xml; charset=utf-8'],
]);

function sha256(bytes: Buffer | Uint8Array | string) {
  return createHash('sha256').update(bytes).digest('hex');
}

function parseCssColor(value: string) {
  const rgbMatch = value.match(/^rgba?\(([^)]+)\)$/);
  if (rgbMatch) {
    const rgbValues = rgbMatch[1];
    assert(rgbValues);
    const components = rgbValues
      .split(/[,\s/]+/)
      .filter(Boolean)
      .map(Number);
    assert(components.length >= 3 && components.slice(0, 3).every(Number.isFinite));
    return {
      channels: components.slice(0, 3),
      alpha: components[3] ?? 1,
    };
  }

  const srgbMatch = value.match(/^color\(srgb\s+([^)]*)\)$/);
  assert(srgbMatch, `Unsupported computed color: ${value}`);
  const srgbValues = srgbMatch[1];
  assert(srgbValues);
  const components = srgbValues
    .split(/[\s/]+/)
    .filter(Boolean)
    .map(Number);
  assert(components.length >= 3 && components.slice(0, 3).every(Number.isFinite));
  return {
    channels: components.slice(0, 3).map((channel) => channel * 255),
    alpha: components[3] ?? 1,
  };
}

function compositeCssBackgrounds(values: string[]) {
  let composite = { channels: [0, 0, 0], alpha: 0 };
  for (const value of values.toReversed()) {
    const layer = parseCssColor(value);
    const alpha = layer.alpha + composite.alpha * (1 - layer.alpha);
    if (alpha === 0) continue;
    composite = {
      channels: layer.channels.map(
        (channel, index) =>
          (channel * layer.alpha +
            (composite.channels[index] ?? 0) * composite.alpha * (1 - layer.alpha)) /
          alpha
      ),
      alpha,
    };
  }
  assert.equal(composite.alpha, 1, 'Result metadata has no opaque background');
  return composite.channels;
}

function contrastRatio(foreground: number[], background: number[]) {
  const luminance = (color: number[]) => {
    const channels = color.map((channel) => {
      const srgb = channel / 255;
      return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
    });
    return (channels[0] ?? 0) * 0.2126 + (channels[1] ?? 0) * 0.7152 + (channels[2] ?? 0) * 0.0722;
  };
  const lighter = Math.max(luminance(foreground), luminance(background));
  const darker = Math.min(luminance(foreground), luminance(background));
  return (lighter + 0.05) / (darker + 0.05);
}

async function settleVisualState(page: Page) {
  await page.evaluate(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await Promise.all(
      document
        .getAnimations()
        .filter((animation) => animation instanceof CSSTransition)
        .map((animation) => animation.finished.catch(() => {}))
    );
    await new Promise((resolve) => requestAnimationFrame(resolve));
  });
}

async function readResultMetadataContrast(page: Page, selector: string) {
  const computed = await page.locator(selector).evaluate((element) => {
    // The browser converts CSS Color 4 values (including interpolated oklab)
    // to the same sRGB channels used by this contrast measurement.
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Contrast measurement requires a 2D canvas');
    const srgb = (value: string) => {
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = value;
      context.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data;
      return `rgba(${r}, ${g}, ${b}, ${(a ?? 0) / 255})`;
    };
    const backgrounds = [];
    for (let current: Element | null = element; current; current = current.parentElement) {
      backgrounds.push(srgb(getComputedStyle(current).backgroundColor));
    }
    const style = getComputedStyle(element);
    return {
      color: srgb(style.color),
      computedColor: style.color,
      backgrounds,
      fontSizePx: Number.parseFloat(style.fontSize),
      opacity: Number.parseFloat(style.opacity),
    };
  });
  const foreground = parseCssColor(computed.color);
  assert.equal(foreground.alpha, 1, `Computed text color is not opaque: ${computed.color}`);
  return {
    ...computed,
    ratio: contrastRatio(foreground.channels, compositeCssBackgrounds(computed.backgrounds)),
  };
}

async function readPreviewPresentation(page: Page) {
  return page.locator('[data-testid="result-image"]').evaluate((image) => {
    if (!(image instanceof HTMLImageElement)) throw new Error('Result preview is not an image');
    const element = image;
    const rect = element.getBoundingClientRect();
    const scale = Math.min(rect.width / element.naturalWidth, rect.height / element.naturalHeight);
    const actual = document.querySelector('[data-testid="preview-size-actual"]');
    const fit = document.querySelector('[data-testid="preview-size-fit"]');
    const scaleIndicator = document.querySelector('[data-testid="preview-scale"]');
    return {
      naturalWidth: element.naturalWidth,
      naturalHeight: element.naturalHeight,
      renderedWidth: rect.width,
      renderedHeight: rect.height,
      scale,
      actualPressed: actual?.getAttribute('aria-pressed'),
      fitPressed: fit?.getAttribute('aria-pressed'),
      scaleText: scaleIndicator?.getAttribute('data-preview-scale') ?? null,
    };
  });
}

function isWithin(parent: string, child: string) {
  const childRelative = relative(parent, child);
  return (
    childRelative === '' ||
    (!childRelative.startsWith(`..${sep}`) && childRelative !== '..' && !isAbsolute(childRelative))
  );
}

function parseCatchAllHeaders(contents: string) {
  const headers = new Map();
  let inCatchAll = false;

  for (const line of contents.split(/\r?\n/)) {
    if (!/^\s/.test(line)) {
      const pattern = line.trim();
      inCatchAll = pattern === '/*';
      continue;
    }
    if (!inCatchAll) continue;

    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const separatorIndex = trimmed.indexOf(':');
    assert(separatorIndex > 0, `Invalid catch-all header in dist/_headers: ${trimmed}`);
    const name = trimmed.slice(0, separatorIndex).trim();
    const value = trimmed.slice(separatorIndex + 1).trim();
    assert(!/[\r\n]/.test(name) && !/[\r\n]/.test(value), 'Unsafe response header');
    headers.set(name, value);
  }

  assert(headers.has('Content-Security-Policy'), 'dist/_headers is missing its catch-all CSP');
  assert.equal(headers.get('Cross-Origin-Opener-Policy'), 'same-origin');
  assert.equal(headers.get('Cross-Origin-Embedder-Policy'), 'require-corp');
  return headers;
}

function parseHeaderRules(contents: string) {
  const rules: HeaderRule[] = [];
  let current: HeaderRule | null = null;
  for (const line of contents.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    if (!/^\s/.test(line)) {
      const pattern = line.trim();
      assert(pattern.startsWith('/'), `Invalid _headers path: ${pattern}`);
      current = { pattern, headers: new Map<string, string>() };
      rules.push(current);
      continue;
    }
    assert(current, '_headers field has no path rule');
    const separator = line.indexOf(':');
    assert(separator > 0, `Invalid _headers field: ${line}`);
    const name = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();
    assert(name && value && !/[\r\n]/.test(value), 'Invalid _headers value');
    const key = name.toLowerCase();
    const prior = current.headers.get(key);
    current.headers.set(key, prior ? `${prior}, ${value}` : value);
  }
  return rules;
}

function matchedHeaders(rules: HeaderRule[], pathname: string, catchAllOnly = false) {
  const headers = new Map<string, string>();
  for (const rule of rules) {
    if (catchAllOnly && rule.pattern !== '/*') continue;
    const escaped = rule.pattern.replace(/[|\\{}()[\]^$+?.]/g, '\\$&').replaceAll('*', '.*');
    if (!new RegExp(`^${escaped}$`).test(pathname)) continue;
    for (const [name, value] of rule.headers) {
      const prior = headers.get(name.toLowerCase());
      headers.set(name.toLowerCase(), prior ? `${prior}, ${value}` : value);
    }
  }
  return headers;
}

function decodeRequestPath(requestUrl: string | undefined) {
  const url = new URL(requestUrl ?? '/', 'http://127.0.0.1');
  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    throw httpStatusError('Malformed URL encoding', 400);
  }
  if (pathname.includes('\0') || pathname.includes('\\')) {
    throw httpStatusError('Unsafe request path', 400);
  }
  const segments = pathname.split('/').filter(Boolean);
  if (
    segments.some((segment) => segment === '.' || segment === '..' || /[:*?"<>|]/.test(segment))
  ) {
    throw httpStatusError('Unsafe request path', 400);
  }
  return segments.length === 0 ? 'index.html' : segments.join('/');
}

async function resolveDistributionFile(distRoot: string, candidate: string) {
  const file = await realpath(candidate);
  if (!isWithin(distRoot, file)) {
    throw httpStatusError('Request resolved outside the distribution root', 400);
  }
  return file;
}

async function resolveStaticFile(distRoot: string, requestUrl: string | undefined) {
  const candidate = resolve(distRoot, decodeRequestPath(requestUrl));
  if (!isWithin(distRoot, candidate)) {
    throw httpStatusError('Request escaped the distribution root', 400);
  }

  const candidateStat = await stat(candidate);
  const fileCandidate = candidateStat.isDirectory() ? join(candidate, 'index.html') : candidate;
  const resolvedFile = await resolveDistributionFile(distRoot, fileCandidate);
  const fileStat = await stat(resolvedFile);
  if (!fileStat.isFile()) {
    throw httpStatusError('Not a file', 404);
  }
  return resolvedFile;
}

export async function startStaticServer(
  bundleRoot: string,
  {
    gzipAssets = false,
    metadataHandler = null,
    recordRetirementOrigin = false,
  }: {
    gzipAssets?: boolean;
    recordRetirementOrigin?: boolean;
    metadataHandler?:
      | ((
          request: import('node:http').IncomingMessage,
          response: import('node:http').ServerResponse
        ) => void | Promise<void>)
      | null;
  } = {}
) {
  let distRoot: string | undefined;
  let distribution = 'dist';
  let headerRules: HeaderRule[] | undefined;
  let assetFailure: AssetFailure | null = null;
  const assetFailureRequests: { path: string; mode: AssetFailure['mode'] }[] = [];
  const observedAssetRequests: string[] = [];
  let observedAssetOverflow = false;
  const observedWasmAssetRequests: string[] = [];
  let observedWasmAssetOverflow = false;
  const missingAssetResponses: { path: string; status: number }[] = [];
  let archivedOrigin = new Map<string, Buffer>();
  const archivePaths = new Set<string>(RETIRED_WEBP_EXECUTABLES.map(({ path }) => '/' + path));
  const callerPaths = new Set<string>(RETIRED_WEBP_CALLERS.map(({ path }) => '/' + path));
  const makeRecorder = () => ({ requests: new Array<RetirementOriginRequest>(), overflow: false });
  const codecRecorder = makeRecorder();
  const callerRecorder = makeRecorder();
  function archivedOriginSnapshot(scope: RetirementOriginScope): RetirementOriginSnapshot {
    const recorder = scope === 'callers' ? callerRecorder : codecRecorder;
    const requests = recorder.requests
      .filter((row) => scope !== false || row.path !== '/' + RETIRED_WEBP_SHIM.path)
      .map((row, index) => ({ ...row, sequence: index + 1 }));
    return {
      distribution,
      overflow: recorder.overflow,
      paths: requests.map((row) => row.path),
      requests,
    };
  }
  async function setArchivedOrigin(
    archive: string | null,
    assets: ReadonlyArray<{ path: string; size: number; sha256: string }>
  ) {
    if (archive === null) {
      assert.equal(assets.length, 0);
      archivedOrigin.clear();
      return;
    }
    assert.deepEqual(
      assets,
      assets.length === RETIRED_WEBP_CALLERS.length
        ? RETIRED_WEBP_CALLERS
        : RETIRED_WEBP_EXECUTABLES
    );
    const root = await realpath(join(bundleRoot, archive));
    assert(isWithin(bundleRoot, root), 'Archived positive control escapes the fixture bundle');
    const entries = await Promise.all(
      assets.map(async (asset) => {
        const path = '/' + asset.path;
        const resolvedFile = await resolveDistributionFile(root, join(root, asset.path));
        const bytes = await readRegularFile(resolvedFile, path, asset.size);
        assert.equal(bytes.length, asset.size);
        assert.equal(sha256(bytes), asset.sha256);
        return [path, bytes] as const;
      })
    );
    assert(recordRetirementOrigin, 'Archived response controls require the removal-only recorder');
    archivedOrigin = new Map(entries);
  }
  function setAssetFailure(failure: AssetFailure | null) {
    assert(
      failure === null ||
        (typeof failure === 'object' &&
          /^\/assets\/[\w-]+[.-][\w-]{8}\.js$/.test(failure.path) &&
          ['404', 'wrong-mime', 'network'].includes(failure.mode)),
      'Asset failure must target one emitted JavaScript path and an allowed response'
    );
    assetFailure = failure;
    assetFailureRequests.length = 0;
  }
  async function setDistribution(relativePath: string) {
    const nextRoot = await realpath(resolve(bundleRoot, relativePath));
    assert(isWithin(bundleRoot, nextRoot), 'Bundled dist asset resolved outside the bundle root');
    assert((await stat(nextRoot)).isDirectory(), 'Bundled dist asset is not a directory');
    const headersFile = await realpath(join(nextRoot, '_headers'));
    assert(isWithin(nextRoot, headersFile), 'dist/_headers resolved outside the distribution root');
    const headersText = await readFile(headersFile, 'utf8');
    parseCatchAllHeaders(headersText);
    const nextHeaders = parseHeaderRules(headersText);
    distRoot = nextRoot;
    distribution = relativePath;
    headerRules = nextHeaders;
  }
  await setDistribution('dist');

  const server = createServer(async (request, response) => {
    try {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        response.writeHead(405, { Allow: 'GET, HEAD' });
        response.end();
        return;
      }

      // Headed stable browsers request this optional icon even without an HTML link.
      // The production app has no favicon; keep the fixture host's response quiet.
      if (request.url === '/favicon.ico') {
        response.writeHead(204);
        response.end();
        return;
      }
      if (metadataHandler && request.url === '/deployment-state.json') {
        await metadataHandler(request, response);
        return;
      }
      const requestUrl = new URL(request.url ?? '/', 'http://127.0.0.1');
      const { pathname } = requestUrl;
      if (recordRetirementOrigin) {
        const path = '/' + decodeURIComponent(pathname).split('/').filter(Boolean).join('/');
        const recorder = archivePaths.has(path)
          ? codecRecorder
          : callerPaths.has(path)
            ? callerRecorder
            : null;
        if (recorder) {
          if (recorder.requests.length >= 128) recorder.overflow = true;
          else {
            const row: RetirementOriginRequest = {
              sequence: recorder.requests.length + 1,
              path,
              target: (request.url ?? '/').slice(0, 512),
              method: request.method,
              distribution,
              requestCacheControl: String(request.headers['cache-control'] ?? '').slice(0, 256),
              disposition: 'pending',
              status: null,
              contentType: null,
              cacheControl: null,
            };
            recorder.requests.push(row);
            response.once('finish', () => {
              row.disposition = 'finished';
              row.status = response.statusCode;
              row.contentType = String(response.getHeader('content-type') ?? '');
              row.cacheControl = String(response.getHeader('cache-control') ?? '');
            });
            response.once('close', () => {
              if (row.disposition === 'pending') row.disposition = 'closed';
            });
          }
        }
      }
      if (/^\/assets\/[\w.-]+\.js$/.test(pathname)) {
        if (observedAssetRequests.length < 512) observedAssetRequests.push(pathname);
        else observedAssetOverflow = true;
      }
      if (/^\/assets\/[\w.-]+\.wasm$/.test(pathname)) {
        if (observedWasmAssetRequests.length < 512) observedWasmAssetRequests.push(pathname);
        else observedWasmAssetOverflow = true;
      }
      const archivedBytes = archivedOrigin.get(pathname);
      if (archivedBytes) {
        for (const [name, value] of matchedHeaders(headerRules ?? [], pathname))
          response.setHeader(name, value);
        response.setHeader(
          'Content-Type',
          MIME_TYPES.get(extname(pathname)) ?? 'application/octet-stream'
        );
        response.setHeader('Content-Length', archivedBytes.length);
        response.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        response.writeHead(200);
        response.end(request.method === 'HEAD' ? undefined : archivedBytes);
        return;
      }
      if (assetFailure && pathname === assetFailure.path) {
        if (assetFailureRequests.length < 128)
          assetFailureRequests.push({ path: pathname, mode: assetFailure.mode });
        if (assetFailure.mode === 'network') {
          response.destroy();
          return;
        }
        for (const [name, value] of matchedHeaders(headerRules ?? [], pathname))
          response.setHeader(name, value);
        response.setHeader('Cache-Control', 'no-store');
        response.setHeader(
          'Content-Type',
          assetFailure.mode === '404' ? 'text/plain; charset=utf-8' : 'text/html; charset=utf-8'
        );
        const body =
          assetFailure.mode === '404' ? 'Not found' : '<!doctype html><title>Unavailable</title>';
        response.writeHead(assetFailure.mode === '404' ? 404 : 200);
        response.end(request.method === 'HEAD' ? undefined : body);
        return;
      }
      assert(distRoot, 'Distribution root was not initialized');
      const file = await resolveStaticFile(distRoot, request.url);
      const bytes = await readFile(file);
      for (const [name, value] of matchedHeaders(headerRules ?? [], pathname))
        response.setHeader(name, value);
      response.setHeader(
        'Content-Type',
        MIME_TYPES.get(extname(file).toLowerCase()) ?? 'application/octet-stream'
      );
      const compressible =
        gzipAssets && ['.js', '.css', '.json'].includes(extname(file).toLowerCase());
      const acceptsGzip = /(?:^|,)\s*gzip\s*(?:;|,|$)/i.test(
        request.headers['accept-encoding'] ?? ''
      );
      const wireBytes = compressible && acceptsGzip ? gzipSync(bytes) : bytes;
      if (compressible) response.setHeader('Vary', 'Accept-Encoding');
      if (wireBytes !== bytes) response.setHeader('Content-Encoding', 'gzip');
      response.setHeader('Content-Length', String(wireBytes.byteLength));
      response.writeHead(200);
      response.end(request.method === 'HEAD' ? undefined : wireBytes);
    } catch (error) {
      const statusCode =
        error instanceof Error &&
        'statusCode' in error &&
        typeof error.statusCode === 'number' &&
        Number.isInteger(error.statusCode)
          ? error.statusCode
          : error instanceof Error && 'code' in error && error.code === 'ENOENT'
            ? 404
            : 500;
      const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
      if (/^\/assets\/[\w.-]+\.js$/.test(pathname) && missingAssetResponses.length < 128)
        missingAssetResponses.push({ path: pathname, status: statusCode });
      for (const [name, value] of matchedHeaders(headerRules ?? [], '/', true))
        response.setHeader(name, value);
      response.setHeader('Content-Type', 'text/plain; charset=utf-8');
      response.setHeader('Cache-Control', 'no-cache');
      response.writeHead(statusCode);
      response.end(statusCode === 404 ? 'Not found' : 'Request rejected');
    }
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });
  const address = server.address();
  assert(address && typeof address === 'object', 'Local acceptance server has no address');
  return {
    server,
    url: `http://127.0.0.1:${address.port}`,
    setDistribution,
    setAssetFailure,
    assetFailureRequests,
    setArchivedOrigin,
    archivedOriginSnapshot,
    observedAssetRequests,
    get observedAssetOverflow() {
      return observedAssetOverflow;
    },
    observedWasmAssetRequests,
    get observedWasmAssetOverflow() {
      return observedWasmAssetOverflow;
    },
    missingAssetResponses,
  };
}

async function closeServer(server: Server) {
  server.closeIdleConnections?.();
  await new Promise<void>((resolveClose, rejectClose) => {
    server.close((error) => (error ? rejectClose(error) : resolveClose()));
  });
}

async function validateBundleFile(bundleRoot: string, relativePath: string) {
  const rootReal = await realpath(bundleRoot);
  const fileReal = await realpath(resolve(rootReal, relativePath));
  assert(isWithin(rootReal, fileReal), `Bundled asset escaped its root: ${relativePath}`);
  const fileStat = await stat(fileReal);
  assert(
    fileStat.isFile() && fileStat.size > 0,
    `Bundled asset is empty or not a file: ${relativePath}`
  );
  return fileReal;
}

async function loadApplication(page: Page, url: string) {
  const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  assert(response, 'Application navigation did not return an HTTP response');
  assert.equal(response.status(), 200, `Application returned HTTP ${response.status()}`);
  const responseHeaders = await response.allHeaders();
  assert.equal(responseHeaders['cross-origin-opener-policy'], 'same-origin');
  assert.equal(responseHeaders['cross-origin-embedder-policy'], 'require-corp');
  assert(responseHeaders['content-security-policy'], 'Application response did not include CSP');
  await page.locator('[data-testid="app"]').waitFor({ state: 'visible', timeout: 30_000 });
  await page.locator('[data-testid="dropzone"]').waitFor({ state: 'visible', timeout: 30_000 });
  assert.equal(
    await page.locator('[data-testid="environment-warning"]').count(),
    0,
    'Stable browser lacks required WebCodecs or WebAssembly support'
  );
  return {
    httpStatus: response.status(),
    crossOriginIsolated: await page.evaluate(() => globalThis.crossOriginIsolated === true),
    csp: true,
  };
}

async function waitForMp4SampleBudgetError(page: Page) {
  const error = page.locator('[data-testid="error-display"]');
  await error.waitFor({ state: 'visible', timeout: 10_000 });
  // ABI error 3 is ResourceLimit, which the owned parser returns before expanding stsz.
  assert.deepEqual(await error.locator('pre').allTextContents(), ['Owned demux parser error 3']);
  return error;
}

async function selectFixture(page: Page, filePath: string, inspectAnalysis = false) {
  if (inspectAnalysis) {
    await page.evaluate(() => {
      const observations: AnalysisObservation[] = [];
      const capture = () => {
        const state = document.querySelector('#app-state')?.textContent?.trim() ?? '';
        const dropzone = document.querySelector('[data-testid="dropzone"]');
        const progress = dropzone?.querySelector('[role="progressbar"]');
        const cancel = document.querySelector('[data-testid="dropzone-cancel-button"]');
        if (!state.startsWith('Analyzing') || !progress || !cancel) return;
        observations.push({
          state,
          busy: dropzone?.getAttribute('aria-busy'),
          ariaValueNow: progress.getAttribute('aria-valuenow'),
          dataProgress: progress.getAttribute('data-progress'),
          cancelLabel: cancel.getAttribute('aria-label'),
          cancelTitle: cancel.getAttribute('title'),
          diagnosticsCount: dropzone?.querySelectorAll('[data-testid="progress-diagnostics"]')
            .length,
          visibleZero: dropzone?.textContent?.includes('0%') ?? false,
        });
      };
      const observer = new MutationObserver(capture);
      observer.observe(document.body, {
        attributes: true,
        characterData: true,
        childList: true,
        subtree: true,
      });
      globalThis.__wmcAnalysisInspector = { observer, observations };
    });
  }
  const input = page.locator('[data-testid="file-input"]');
  await input.setInputFiles(filePath);
  await page.waitForFunction(
    () => {
      const button = document.querySelector('[data-testid="convert-button"]');
      return button instanceof HTMLButtonElement && !button.disabled;
    },
    undefined,
    { timeout: 30_000 }
  );
  const metadata = page.locator('[data-testid="video-metadata"]');
  await metadata.waitFor({ state: 'visible', timeout: 30_000 });
  assert(
    (await metadata.textContent())?.includes(basename(filePath)),
    'Selected fixture name is absent from metadata'
  );
  if (!inspectAnalysis) return null;
  const observations = await page.evaluate(() => {
    const inspector = globalThis.__wmcAnalysisInspector;
    inspector?.observer.disconnect();
    Reflect.deleteProperty(globalThis, '__wmcAnalysisInspector');
    return inspector?.observations ?? [];
  });
  for (const observation of observations) {
    assert.equal(observation.busy, 'true', 'Analysis was not busy');
    assert.equal(
      observation.ariaValueNow,
      null,
      'Unknown analysis exposed a numeric progress value'
    );
    assert.equal(
      observation.dataProgress,
      null,
      'Unknown analysis exposed synthetic progress data'
    );
    assert.equal(observation.cancelLabel, 'Cancel analysis');
    assert.equal(observation.cancelTitle, 'Cancel analysis');
    assert.equal(observation.diagnosticsCount, 0, 'Analysis displayed conversion diagnostics');
    assert.equal(observation.visibleZero, false, 'Analysis displayed synthetic zero percent');
  }
  return { status: observations.length > 0 ? 'observed' : 'not-observed', observations };
}

async function chooseOption(page: Page, group: string, value: string) {
  const option = page.locator(`[data-testid="option-${group}-${value}"]`);
  if (!(await option.isVisible())) {
    const advanced = page.locator('[data-testid="advanced-settings"]');
    assert.equal(
      await advanced.count(),
      1,
      `Hidden ${group}=${value} option has no advanced-settings disclosure`
    );
    await advanced.locator('summary').click();
  }
  await option.click();
  assert.equal(
    await option.locator('input').isChecked(),
    true,
    `${group}=${value} was not selected`
  );
}

async function proceedIfPrompted(page: Page) {
  const confirmation = page.locator('[data-testid="modal-confirm-button"]');
  if (await confirmation.isVisible()) await confirmation.click();
}

async function waitForConversionOutcome(page: Page, timeout: number) {
  await page.waitForFunction(
    () => {
      const visible = (element: Element | null) =>
        element instanceof HTMLElement && element.getClientRects().length > 0;
      return (
        visible(document.querySelector('[data-testid="result-section"]')) ||
        visible(document.querySelector('[data-testid="error-display"]'))
      );
    },
    undefined,
    { timeout }
  );
  const error = page.locator('[data-testid="error-display"]');
  const errorVisible = await error.isVisible();
  const errorText = errorVisible ? (await error.textContent())?.trim() : null;
  assert.equal(errorVisible, false, `Conversion failed: ${errorText ?? 'unknown error'}`);
  await page.locator('[data-testid="result-section"]').waitFor({ state: 'visible' });
}

async function readDownload(download: Download) {
  const stream = await download.createReadStream();
  assert(stream, 'Browser download did not expose a readable stream');
  const chunks = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function validateOutput(
  bytes: Buffer,
  format: 'gif' | 'webp',
  expectedWidth = 80,
  expectedHeight = 45
) {
  assert(bytes.byteLength > 100, `${format.toUpperCase()} output is unexpectedly small`);
  if (format === 'gif') {
    assert(
      ['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('ascii')),
      'GIF output has invalid magic bytes'
    );
    assert.equal(bytes.at(-1), 0x3b, 'GIF output is missing its trailer');
    assert.equal(bytes.readUInt16LE(6), expectedWidth, 'GIF output width is unexpected');
    assert.equal(bytes.readUInt16LE(8), expectedHeight, 'GIF output height is unexpected');
    return;
  }
  assert.equal(
    bytes.subarray(0, 4).toString('ascii'),
    'RIFF',
    'WebP output has invalid RIFF magic'
  );
  assert.equal(
    bytes.subarray(8, 12).toString('ascii'),
    'WEBP',
    'WebP output has invalid WEBP magic'
  );
  assert.equal(
    bytes.readUInt32LE(4) + 8,
    bytes.byteLength,
    'WebP RIFF size does not match its download'
  );
}

async function recordScreenshot(
  page: Page,
  outputRoot: string,
  fileName: string,
  artifacts: Artifact[],
  fullPage = true
) {
  const path = join(outputRoot, fileName);
  await page.screenshot({ path, fullPage, animations: 'disabled', caret: 'hide' });
  const bytes = await readFile(path);
  artifacts.push({
    kind: 'screenshot',
    file: fileName,
    bytes: bytes.byteLength,
    sha256: sha256(bytes),
  });
}

async function recordChromeZoomScreenshot(
  page: Page,
  outputRoot: string,
  fileName: string,
  artifacts: Artifact[]
) {
  const session = await page.context().newCDPSession(page);
  try {
    await session.send('Page.bringToFront');
    // An omitted clip follows Chrome's real zoomed surface, not Playwright's pre-zoom viewport.
    const { data } = await session.send('Page.captureScreenshot', {
      format: 'png',
      fromSurface: true,
      captureBeyondViewport: false,
    });
    const bytes = Buffer.from(data, 'base64');
    assert.equal(
      bytes.subarray(0, 8).toString('hex'),
      '89504e470d0a1a0a',
      'Chrome zoom capture is not a PNG'
    );
    await writeFile(join(outputRoot, fileName), bytes);
    artifacts.push({
      kind: 'screenshot',
      file: fileName,
      bytes: bytes.byteLength,
      sha256: sha256(bytes),
    });
    return {
      method: 'cdp-page-capture-screenshot-no-clip',
      width: bytes.readUInt32BE(16),
      height: bytes.readUInt32BE(20),
    };
  } finally {
    await session.detach();
  }
}

async function readForcedColorsControlDiagnostics(page: Page) {
  return page.evaluate(() => ({
    viewport: { width: innerWidth, height: innerHeight, scrollY },
    controls: ['download-result-button', 'download-result-label', 'result-preview-toggle'].map(
      (testId) => {
        const element = document.querySelector(`[data-testid="${testId}"]`);
        if (!(element instanceof HTMLElement)) return { testId, present: false };
        const style = getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return {
          testId,
          present: true,
          textContent: element.textContent?.trim() ?? '',
          color: style.color,
          backgroundColor: style.backgroundColor,
          forcedColorAdjust: style.forcedColorAdjust,
          visibility: style.visibility,
          display: style.display,
          opacity: style.opacity,
          hasClientRect: element.getClientRects().length > 0,
          rect: {
            top: rect.top,
            right: rect.right,
            bottom: rect.bottom,
            left: rect.left,
            width: rect.width,
            height: rect.height,
          },
        };
      }
    ),
  }));
}

async function readResultDiscoveryState(page: Page, format: 'gif' | 'webp') {
  return page.evaluate((expectedFormat) => {
    const button = document.querySelector('[data-testid="download-result-button"]');
    const image = document.querySelector('[data-testid="result-image"]');
    const summary = document.querySelector('[data-testid="result-summary"]');
    const activeElement = document.activeElement;
    const serializeRect = (element: Element | null) => {
      if (!(element instanceof HTMLElement)) return null;
      const rect = element.getBoundingClientRect();
      return {
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
        left: rect.left,
        width: rect.width,
        height: rect.height,
      };
    };
    const buttonRect = serializeRect(button);

    return {
      format: expectedFormat,
      viewport: {
        width: innerWidth,
        height: innerHeight,
        scrollX,
        scrollY,
      },
      activeElement: activeElement
        ? {
            tag: activeElement.tagName.toLowerCase(),
            id: activeElement.id || null,
            testId: activeElement.getAttribute('data-testid'),
          }
        : null,
      button: {
        present: button instanceof HTMLElement,
        focused: button instanceof HTMLElement && activeElement === button,
        href: button instanceof HTMLAnchorElement ? button.getAttribute('href') : null,
        clientRectCount: button instanceof HTMLElement ? button.getClientRects().length : 0,
        rect: buttonRect,
        withinViewport:
          buttonRect !== null &&
          buttonRect.top >= 0 &&
          buttonRect.right <= innerWidth &&
          buttonRect.bottom <= innerHeight &&
          buttonRect.left >= 0,
      },
      summary: {
        present: summary instanceof HTMLElement,
        text: summary?.textContent?.trim() ?? null,
        beforeDownload:
          summary instanceof HTMLElement && button instanceof HTMLElement
            ? Boolean(summary.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING)
            : false,
        downloadBeforePreview:
          button instanceof HTMLElement && image instanceof HTMLImageElement
            ? Boolean(button.compareDocumentPosition(image) & Node.DOCUMENT_POSITION_FOLLOWING)
            : false,
      },
      image: {
        present: image instanceof HTMLImageElement,
        complete: image instanceof HTMLImageElement ? image.complete : null,
        naturalWidth: image instanceof HTMLImageElement ? image.naturalWidth : null,
        naturalHeight: image instanceof HTMLImageElement ? image.naturalHeight : null,
        rect: serializeRect(image),
        skeletonPresent:
          image instanceof HTMLImageElement
            ? image.parentElement?.querySelector('.animate-pulse') !== null
            : null,
      },
    };
  }, format);
}

async function convertSmallFixture(
  page: Page,
  baseUrl: string,
  fixturePath: string,
  format: 'gif' | 'webp',
  outputRoot: string,
  artifacts: Artifact[],
  reusePage = false
) {
  await page.setViewportSize(
    format === 'webp' ? { width: 390, height: 844 } : { width: 1280, height: 900 }
  );
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  if (!reusePage) await loadApplication(page, baseUrl);
  const analysis = await selectFixture(page, fixturePath, true);
  await chooseOption(page, 'format', format);
  await chooseOption(page, 'quality', 'low');
  await chooseOption(page, 'scale', '0.5');
  await page.locator('[data-testid="convert-button"]').click();
  await proceedIfPrompted(page);
  await waitForConversionOutcome(page, CONVERSION_TIMEOUT_MS);

  const previewToggle = page.locator('[data-testid="result-preview-toggle"]');
  await previewToggle.waitFor({ state: 'visible', timeout: 30_000 });
  assert.equal(await previewToggle.getAttribute('aria-expanded'), 'false');
  assert.equal((await previewToggle.textContent())?.trim(), 'Show animated preview');
  assert.equal(await page.locator('[data-testid="result-image"]').count(), 0);
  assert.equal(await page.locator('[data-testid="result-preview-hidden"]').isVisible(), true);
  const downloadHref = await page
    .locator('[data-testid="download-result-button"]')
    .getAttribute('href');
  assert(downloadHref?.startsWith('blob:'), 'Reduced-motion result has no download URL');
  assert.equal(
    await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches),
    true,
    'Reduced-motion emulation was not active in the product page'
  );

  let initialDiscovery: Awaited<ReturnType<typeof readResultDiscoveryState>>;
  try {
    await page.waitForFunction(
      () => {
        const button = document.querySelector('[data-testid="download-result-button"]');
        if (!(button instanceof HTMLElement) || document.activeElement !== button) return false;
        const rect = button.getBoundingClientRect();
        return rect.top >= 0 && rect.bottom <= innerHeight;
      },
      undefined,
      { timeout: 5_000 }
    );
    initialDiscovery = await readResultDiscoveryState(page, format);
  } catch (error) {
    initialDiscovery = await readResultDiscoveryState(page, format);
    const diagnosticFile = `${PROFILE_ID}-${format}-discovery-failure.json`;
    const diagnosticBytes = Buffer.from(`${JSON.stringify(initialDiscovery, null, 2)}\n`);
    await writeFile(join(outputRoot, diagnosticFile), diagnosticBytes);
    artifacts.push({
      kind: 'diagnostic',
      file: diagnosticFile,
      bytes: diagnosticBytes.byteLength,
      sha256: sha256(diagnosticBytes),
    });
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Result discovery failed for ${format}: ${JSON.stringify(initialDiscovery)}; ${reason}`
    );
  }
  assert.equal(initialDiscovery.button.focused, true, 'Download did not receive completion focus');
  assert.equal(initialDiscovery.summary.present, true, 'Reduced-motion result summary is missing');
  assert.equal(initialDiscovery.summary.beforeDownload, true);
  assert.equal(initialDiscovery.image.present, false, 'Reduced-motion result auto-played');
  await recordScreenshot(
    page,
    outputRoot,
    `${PROFILE_ID}-${format}-reduced-default.png`,
    artifacts
  );

  await previewToggle.focus();
  await page.keyboard.press('Enter');
  assert.equal(await previewToggle.getAttribute('aria-expanded'), 'true');
  assert.equal((await previewToggle.textContent())?.trim(), 'Hide animated preview');
  assert.equal(await previewToggle.evaluate((button) => document.activeElement === button), true);
  const preview = page.locator('[data-testid="result-image"]');
  await preview.waitFor({ state: 'visible', timeout: 30_000 });
  await page.waitForFunction(
    () => {
      const image = document.querySelector('[data-testid="result-image"]');
      return image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0;
    },
    undefined,
    { timeout: 30_000 }
  );
  const dimensions = await preview.evaluate((image) => {
    if (!(image instanceof HTMLImageElement)) throw new Error('Result preview is not an image');
    return { width: image.naturalWidth, height: image.naturalHeight };
  });
  assert.deepEqual(dimensions, { width: 80, height: 45 });

  const discovery = await readResultDiscoveryState(page, format);
  assert.equal(discovery.summary.present, true, 'Result summary is missing');
  assert.equal(discovery.summary.beforeDownload, true, 'Result summary does not precede download');
  assert.equal(
    discovery.summary.downloadBeforePreview,
    true,
    'Primary download does not precede the preview'
  );
  assert(
    discovery.summary.text?.includes('80×45'),
    'Result summary omitted the encoded resolution'
  );

  await settleVisualState(page);
  const actualPresentation = await readPreviewPresentation(page);
  assert.equal(actualPresentation.actualPressed, 'true');
  assert.equal(actualPresentation.fitPressed, 'false');
  assert(
    actualPresentation.scale > 0 && actualPresentation.scale <= 1.01,
    `Actual-size preview was enlarged: ${JSON.stringify(actualPresentation)}`
  );
  assert.equal(
    Number.parseInt(actualPresentation.scaleText ?? '', 10),
    Math.round(actualPresentation.scale * 100),
    'Actual-size scale indicator does not match rendered geometry'
  );

  await page.locator('[data-testid="preview-size-fit"]').click();
  await page.waitForFunction(
    () => {
      const image = document.querySelector('[data-testid="result-image"]');
      if (!(image instanceof HTMLImageElement) || image.naturalWidth <= 0) return false;
      const rect = image.getBoundingClientRect();
      return Math.min(rect.width / image.naturalWidth, rect.height / image.naturalHeight) > 1.1;
    },
    undefined,
    { timeout: 5_000 }
  );
  await settleVisualState(page);
  const fitPresentation = await readPreviewPresentation(page);
  assert.equal(fitPresentation.actualPressed, 'false');
  assert.equal(fitPresentation.fitPressed, 'true');
  assert(
    fitPresentation.scale > 1.1,
    `Fit preview did not use the available area: ${JSON.stringify(fitPresentation)}`
  );
  assert.equal(
    Number.parseInt(fitPresentation.scaleText ?? '', 10),
    Math.round(fitPresentation.scale * 100),
    'Fit scale indicator does not match rendered geometry'
  );

  await page.locator('[data-testid="preview-size-actual"]').click();
  await page.waitForFunction(
    () => {
      const image = document.querySelector('[data-testid="result-image"]');
      if (!(image instanceof HTMLImageElement) || image.naturalWidth <= 0) return false;
      const rect = image.getBoundingClientRect();
      return Math.min(rect.width / image.naturalWidth, rect.height / image.naturalHeight) <= 1.01;
    },
    undefined,
    { timeout: 5_000 }
  );
  await settleVisualState(page);

  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await settleVisualState(page);
  const lightMetadataContrast = {
    summary: await readResultMetadataContrast(page, '[data-testid="result-summary"]'),
    details: await readResultMetadataContrast(page, '[data-result-quality]'),
  };
  for (const [surface, contrast] of Object.entries(lightMetadataContrast)) {
    assert(contrast.fontSizePx >= 12, `Light ${surface} metadata is smaller than 12 CSS px`);
    assert.equal(contrast.opacity, 1, `Light ${surface} metadata is translucent`);
    assert(
      contrast.ratio >= 4.5,
      `Light ${surface} metadata contrast is ${contrast.ratio.toFixed(2)}:1`
    );
  }
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await settleVisualState(page);
  const darkMetadataContrast = {
    summary: await readResultMetadataContrast(page, '[data-testid="result-summary"]'),
    details: await readResultMetadataContrast(page, '[data-result-quality]'),
  };
  for (const [surface, contrast] of Object.entries(darkMetadataContrast)) {
    assert(contrast.fontSizePx >= 12, `Dark ${surface} metadata is smaller than 12 CSS px`);
    assert.equal(contrast.opacity, 1, `Dark ${surface} metadata is translucent`);
    assert(
      contrast.ratio >= 4.5,
      `Dark ${surface} metadata contrast is ${contrast.ratio.toFixed(2)}:1`
    );
  }
  await recordScreenshot(page, outputRoot, `${PROFILE_ID}-${format}-dark.png`, artifacts);
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce', forcedColors: 'active' });
  await settleVisualState(page);
  const forcedColors: {
    active: boolean;
    horizontalOverflow: number;
    previewToggleVisible: boolean;
    downloadVisible: boolean;
    beforeFullPageScreenshot?: Awaited<ReturnType<typeof readForcedColorsControlDiagnostics>>;
    beforeViewportScreenshot?: Awaited<ReturnType<typeof readForcedColorsControlDiagnostics>>;
    downloadLabelContrast?: Awaited<ReturnType<typeof readResultMetadataContrast>>;
  } = await page.evaluate(() => ({
    active: matchMedia('(forced-colors: active)').matches,
    horizontalOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    previewToggleVisible:
      (document.querySelector('[data-testid="result-preview-toggle"]')?.getClientRects().length ??
        0) > 0,
    downloadVisible:
      (document.querySelector('[data-testid="download-result-button"]')?.getClientRects().length ??
        0) > 0,
  }));
  assert.equal(forcedColors.active, true, 'Forced Colors emulation was not active');
  assert(forcedColors.horizontalOverflow <= 1, 'Forced Colors result overflowed horizontally');
  assert.equal(forcedColors.previewToggleVisible, true);
  assert.equal(forcedColors.downloadVisible, true);
  // DOM styles and geometry are diagnostics, not proof that text pixels are legible.
  const beforeFullPageScreenshot = await readForcedColorsControlDiagnostics(page);
  forcedColors.beforeFullPageScreenshot = beforeFullPageScreenshot;
  const downloadControl = beforeFullPageScreenshot.controls.find(
    (control) => control.testId === 'download-result-button'
  );
  const downloadLabel = beforeFullPageScreenshot.controls.find(
    (control) => control.testId === 'download-result-label'
  );
  assert(downloadControl, 'Forced Colors download control diagnostics are missing');
  assert(downloadLabel, 'Forced Colors download label diagnostics are missing');
  assert.equal(downloadLabel.present, true, 'Forced Colors download label is missing');
  assert.equal(downloadControl.forcedColorAdjust, 'none');
  assert.equal(downloadLabel.forcedColorAdjust, 'none');
  assert.equal(downloadLabel.color, downloadControl.color);
  assert.equal(parseCssColor(downloadLabel.backgroundColor).alpha, 0);
  const downloadLabelContrast = await readResultMetadataContrast(
    page,
    '[data-testid="download-result-label"]'
  );
  forcedColors.downloadLabelContrast = downloadLabelContrast;
  assert.equal(downloadLabelContrast.opacity, 1);
  assert(downloadLabelContrast.fontSizePx >= 12);
  assert(
    downloadLabelContrast.ratio >= 4.5,
    'Forced Colors download label and background have insufficient computed contrast'
  );
  await recordScreenshot(page, outputRoot, `${PROFILE_ID}-${format}-forced-colors.png`, artifacts);
  await page.locator('[data-testid="download-result-button"]').scrollIntoViewIfNeeded();
  await page.locator('[data-testid="result-preview-toggle"]').scrollIntoViewIfNeeded();
  await settleVisualState(page);
  forcedColors.beforeViewportScreenshot = await readForcedColorsControlDiagnostics(page);
  await recordScreenshot(
    page,
    outputRoot,
    `${PROFILE_ID}-${format}-forced-colors-viewport.png`,
    artifacts,
    false
  );
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce', forcedColors: 'none' });
  await settleVisualState(page);
  await recordScreenshot(page, outputRoot, `${PROFILE_ID}-${format}-result.png`, artifacts);

  await previewToggle.focus();
  await page.keyboard.press('Space');
  assert.equal(await previewToggle.getAttribute('aria-expanded'), 'false');
  assert.equal((await previewToggle.textContent())?.trim(), 'Show animated preview');
  assert.equal(await previewToggle.evaluate((button) => document.activeElement === button), true);
  assert.equal(await page.locator('[data-testid="result-image"]').count(), 0);
  assert.equal(await page.locator('[data-testid="result-preview-hidden"]').isVisible(), true);
  assert.equal(
    await page.locator('[data-testid="download-result-button"]').getAttribute('href'),
    downloadHref,
    'Hiding the preview revoked or replaced the download URL'
  );
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' });
  assert.equal(
    await page.locator('[data-testid="result-image"]').count(),
    0,
    'A motion preference change overrode the explicit hide choice'
  );
  await recordScreenshot(page, outputRoot, `${PROFILE_ID}-${format}-hidden.png`, artifacts);

  const downloadPromise = page.waitForEvent('download', { timeout: 30_000 });
  await page.locator('[data-testid="download-result-button"]').click();
  const download = await downloadPromise;
  assert(
    download.suggestedFilename().toLowerCase().endsWith(`.${format}`),
    'Downloaded file has the wrong extension'
  );
  const bytes = await readDownload(download);
  validateOutput(bytes, format);
  const outputFile = `${PROFILE_ID}-${format}.${format}`;
  await writeFile(join(outputRoot, outputFile), bytes);
  artifacts.push({
    kind: 'converted-media',
    file: outputFile,
    bytes: bytes.byteLength,
    sha256: sha256(bytes),
  });

  return {
    id: `h264-to-${format}`,
    status: 'passed',
    analysis,
    preview: dimensions,
    previewControl: {
      reducedMotionDefaultHidden: true,
      keyboardShowAndHide: true,
      explicitHideSurvivedPreferenceChange: true,
      imageDetachedWhenHidden: true,
      downloadUrlRetainedWhenHidden: true,
      downloadedWhileHidden: true,
    },
    presentation: {
      actual: actualPresentation,
      fit: fitPresentation,
      metadataContrast: {
        light: lightMetadataContrast,
        dark: darkMetadataContrast,
      },
      forcedColors,
    },
    download: {
      file: outputFile,
      bytes: bytes.byteLength,
      sha256: sha256(bytes),
      focusedAndVisibleOnCompletion: initialDiscovery.button.focused,
      discovery: { initial: initialDiscovery, shown: discovery },
    },
  };
}

function formatTrimTime(seconds: number) {
  const minutes = Math.floor(seconds / 60);
  const remaining = (seconds - minutes * 60).toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
  return `${minutes}:${remaining.padStart(2, '0')}`;
}

async function applyContractSettings(page: Page, contract: OutputContractCase) {
  await chooseOption(page, 'format', contract.format);
  await chooseOption(page, 'quality', contract.settings.quality);
  await chooseOption(page, 'scale', contract.settings.scale);
  await chooseOption(page, 'smart-frame-skip', contract.settings.smartFrameSkip);
  if (contract.settings.trimStart > 0 || contract.settings.trimEnd > 0) {
    const start = page.locator('#trim-start-input');
    const end = page.locator('#trim-end-input');
    await start.fill(formatTrimTime(contract.settings.trimStart));
    await start.press('Enter');
    await end.fill(formatTrimTime(contract.settings.trimEnd));
    await end.press('Enter');
  }
}

async function convertOutputContract(
  page: Page,
  baseUrl: string,
  fixturePath: string,
  contract: OutputContractCase,
  markers: Record<string, number[]>,
  outputRoot: string,
  artifacts: Artifact[],
  reload = true,
  outputFileOverride?: string
) {
  await page.setViewportSize({ width: 1280, height: 900 });
  if (reload) await loadApplication(page, baseUrl);
  assert.equal(
    await page.evaluate(() => typeof VideoDecoder === 'function'),
    true,
    `${contract.id}: stable browser explicitly lacks VideoDecoder`
  );
  await selectFixture(page, fixturePath);
  await applyContractSettings(page, contract);
  await page.evaluate(() => globalThis.__wmcPressureProbe?.reset());
  await page.locator('[data-testid="convert-button"]').click();
  await proceedIfPrompted(page);
  await waitForConversionOutcome(page, CONVERSION_TIMEOUT_MS);

  const preview = page.locator('[data-testid="result-image"]');
  await preview.waitFor({ state: 'visible', timeout: 30_000 });
  await page.waitForFunction(
    () => {
      const image = document.querySelector('[data-testid="result-image"]');
      return image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0;
    },
    undefined,
    { timeout: 30_000 }
  );
  assert.deepEqual(
    await preview.evaluate((image) => {
      if (!(image instanceof HTMLImageElement)) throw new Error('Result preview is not an image');
      return { width: image.naturalWidth, height: image.naturalHeight };
    }),
    { width: contract.expected.width, height: contract.expected.height },
    `${contract.id}: preview geometry`
  );

  const downloadPromise = page.waitForEvent('download', { timeout: 30_000 });
  await page.locator('[data-testid="download-result-button"]').click();
  const bytes = await readDownload(await downloadPromise);
  const outputFile = outputFileOverride ?? `${PROFILE_ID}-${contract.id}.${contract.format}`;
  await writeFile(join(outputRoot, outputFile), bytes);
  artifacts.push({
    kind: 'output-contract-media',
    file: outputFile,
    bytes: bytes.byteLength,
    sha256: sha256(bytes),
  });
  validateOutput(bytes, contract.format, contract.expected.width, contract.expected.height);
  const decoded = await verifyAnimatedOutput(page, bytes, contract, markers);
  const gifDelaysCs = contract.format === 'gif' ? parseGifDelaysCs(bytes) : null;
  if (gifDelaysCs) {
    assert(
      gifDelaysCs.every((delay) => delay >= 2 && delay <= 200),
      `${contract.id}: an emitted record is not viewer-safe`
    );
  }
  const exactOracle =
    contract.id === 'cfr-trim-gif'
      ? await compareAnimatedOutputExact(page, bytes, bytes, contract.format)
      : null;
  return {
    id: `output-contract-${contract.id}`,
    status: 'passed',
    fixture: contract.fixture,
    format: contract.format,
    decoded,
    gifDelaysCs,
    exactOracle,
    output: { file: outputFile, bytes: bytes.byteLength, sha256: sha256(bytes) },
  };
}

async function exerciseUiDisclosures(
  page: Page,
  baseUrl: string,
  fixturePath: string,
  outputRoot: string,
  artifacts: Artifact[]
) {
  await loadApplication(page, baseUrl);
  await selectFixture(page, fixturePath);

  const metadata = page.locator('[data-testid="video-metadata"]');
  const metadataSummary = metadata.locator('summary');
  assert.equal(await metadata.evaluate((element) => element.tagName), 'DETAILS');
  assert.equal(
    await metadata.evaluate((element) => element instanceof HTMLDetailsElement && element.open),
    false
  );
  assert(
    (await metadataSummary.evaluate((element) => element.getBoundingClientRect().height)) >= 44,
    'Metadata disclosure summary is smaller than the minimum interaction target'
  );
  await metadataSummary.focus();
  await page.keyboard.press('Enter');
  assert.equal(
    await metadata.evaluate((element) => element instanceof HTMLDetailsElement && element.open),
    true
  );
  assert.equal(
    await metadataSummary.evaluate((element) => document.activeElement === element),
    true
  );
  assert(
    (await metadata.textContent())?.includes(basename(fixturePath)),
    'Metadata disclosure omitted the selected fixture name'
  );

  const advanced = page.locator('[data-testid="advanced-settings"]');
  const advancedSummary = advanced.locator('summary');
  assert.equal(await advanced.evaluate((element) => element.tagName), 'DETAILS');
  assert.equal(
    await advanced.evaluate((element) => element instanceof HTMLDetailsElement && element.open),
    false
  );
  assert(
    (await advancedSummary.evaluate((element) => element.getBoundingClientRect().height)) >= 44,
    'Advanced-settings summary is smaller than the minimum interaction target'
  );
  await advancedSummary.focus();
  await page.keyboard.press('Enter');
  assert.equal(
    await advanced.evaluate((element) => element instanceof HTMLDetailsElement && element.open),
    true
  );
  assert.equal(
    await advancedSummary.evaluate((element) => document.activeElement === element),
    true
  );

  await chooseOption(page, 'smart-frame-skip', 'off');
  const offInput = page.locator('[data-testid="option-smart-frame-skip-off"] input');
  const lowOption = page.locator('[data-testid="option-smart-frame-skip-low"]');
  const lowInput = lowOption.locator('input');
  await offInput.focus();
  await page.keyboard.press('ArrowRight');
  assert.equal(
    await lowInput.isChecked(),
    true,
    'Keyboard did not select the next frame-skip mode'
  );
  const lowLabel = await lowOption.getAttribute('aria-label');
  assert(lowLabel, 'Frame-skip option has no accessible label');
  assert(
    (await advancedSummary.textContent())?.includes(lowLabel),
    'Advanced-settings summary did not reflect the keyboard selection'
  );

  await chooseOption(page, 'format', 'webp');
  await chooseOption(page, 'quality', 'high');
  await chooseOption(page, 'scale', '1');
  const startInput = page.locator('#trim-start-input');
  const endInput = page.locator('#trim-end-input');
  await startInput.fill('0:00.3');
  await startInput.press('Enter');
  await endInput.fill('0:00.7');
  await endInput.press('Enter');
  const trimBeforeSharing = {
    start: await startInput.inputValue(),
    end: await endInput.inputValue(),
  };
  const sharing = page.locator('[data-testid="sharing-settings"]');
  const sharingSummary = sharing.locator('summary');
  const sharingButton = sharing.locator('[data-testid="sharing-settings-button"]');
  const convertButton = page.locator('[data-testid="convert-button"]');
  assert.equal(await sharing.evaluate((element) => element.tagName), 'DETAILS');
  assert.equal(
    await sharing.evaluate((element) => element instanceof HTMLDetailsElement && element.open),
    false
  );
  assert.equal(await sharingButton.isVisible(), false, 'Collapsed sharing action is visible');
  assert.equal(
    await convertButton.evaluate((convert, sharingSelector) => {
      const details = document.querySelector(sharingSelector);
      return details
        ? Boolean(convert.compareDocumentPosition(details) & Node.DOCUMENT_POSITION_FOLLOWING)
        : false;
    }, '[data-testid="sharing-settings"]'),
    true,
    'Sharing guidance does not follow the primary Convert action'
  );
  await sharingSummary.click();
  assert.equal(await sharingButton.isVisible(), true, 'Sharing action did not expand');
  await sharingButton.click();
  assert.equal(await page.locator('[data-testid="option-format-webp"] input').isChecked(), true);
  assert.equal(await page.locator('[data-testid="option-quality-low"] input').isChecked(), true);
  assert.equal(await page.locator('[data-testid="option-scale-0.5"] input').isChecked(), true);
  assert.equal(await lowInput.isChecked(), true, 'Sharing action changed frame skip');
  assert.deepEqual(
    { start: await startInput.inputValue(), end: await endInput.inputValue() },
    trimBeforeSharing,
    'Sharing action changed the selected trim range'
  );
  assert.equal(await sharingButton.isDisabled(), true, 'Applied sharing action remained enabled');
  assert.equal(
    await convertButton.isEnabled(),
    true,
    'Sharing action did not leave conversion ready'
  );
  assert.equal(await page.locator('[data-testid="result-section"]').isVisible(), false);
  await chooseOption(page, 'quality', 'high');
  assert.equal(
    await sharingButton.isEnabled(),
    true,
    'Manual override did not re-enable sharing action'
  );

  await recordScreenshot(page, outputRoot, `${PROFILE_ID}-disclosures.png`, artifacts);
  await advancedSummary.focus();
  await page.keyboard.press('Space');
  assert.equal(
    await advanced.evaluate((element) => element instanceof HTMLDetailsElement && element.open),
    false
  );
  await metadataSummary.focus();
  await page.keyboard.press('Space');
  assert.equal(
    await metadata.evaluate((element) => element instanceof HTMLDetailsElement && element.open),
    false
  );

  return {
    id: 'native-disclosures-keyboard',
    status: 'passed',
    metadataDisclosure: true,
    advancedDisclosure: true,
    keyboardSelection: 'smart-frame-skip-low',
    sharingSettings: {
      preserved: ['format-webp', 'trim-range', 'smart-frame-skip-low'],
      applied: ['quality-low', 'scale-0.5'],
      manualOverride: 'quality-high',
      automaticConversion: false,
    },
  };
}

async function exerciseLongLocaleResult(page: Page, outputRoot: string, artifacts: Artifact[]) {
  await page.setViewportSize({ width: 800, height: 800 });
  const toggle = page.locator('[data-testid="result-preview-toggle"]');
  const download = page.locator('[data-testid="download-result-button"]');
  assert.equal(await page.locator('[data-testid="result-section"]').isVisible(), true);
  if ((await toggle.getAttribute('aria-expanded')) === 'true') await toggle.click();
  const downloadHref = await download.getAttribute('href');
  assert(downloadHref?.startsWith('blob:'), 'Localized result has no Blob download');

  const observations = [];
  for (const { locale, dir, showLabel } of [
    { locale: 'es', dir: 'ltr', showLabel: 'Mostrar vista previa animada' },
    { locale: 'ar', dir: 'rtl', showLabel: 'إظهار المعاينة المتحركة' },
  ]) {
    await page.locator('[data-testid="language-selector"]').selectOption(locale);
    await page.waitForFunction(
      ({ locale, showLabel }) =>
        document.documentElement.lang === locale &&
        document.querySelector('[data-testid="result-preview-toggle"]')?.textContent?.trim() ===
          showLabel,
      { locale, showLabel }
    );
    const layout = await page.evaluate(() => {
      const controls = [
        document.querySelector('[data-testid="result-preview-toggle"]'),
        document.querySelector('[data-testid="download-result-button"]'),
        document.querySelector('[data-testid="language-selector"]'),
      ];
      return {
        lang: document.documentElement.lang,
        dir: document.documentElement.dir,
        viewportWidth: innerWidth,
        documentWidth: document.documentElement.scrollWidth,
        controls: controls.map((control) => {
          const rect = control?.getBoundingClientRect();
          return {
            text: control?.textContent?.trim() ?? null,
            left: rect?.left ?? null,
            right: rect?.right ?? null,
            height: rect?.height ?? null,
            fontSizePx: control ? Number.parseFloat(getComputedStyle(control).fontSize) : null,
          };
        }),
      };
    });
    assert.equal(layout.lang, locale);
    assert.equal(layout.dir, dir);
    assert(
      layout.documentWidth <= layout.viewportWidth + 1,
      `${locale} result overflows horizontally`
    );
    for (const [index, control] of layout.controls.entries()) {
      assert(control.left !== null && control.left >= -1, `${locale} control is clipped at start`);
      assert(
        control.right !== null && control.right <= layout.viewportWidth + 1,
        `${locale} control is clipped at end`
      );
      assert(
        control.height !== null && control.height >= (index < 2 ? 44 : 28),
        `${locale} control is too short`
      );
      assert(
        control.fontSizePx !== null && control.fontSizePx >= 12,
        `${locale} control text is too small`
      );
    }
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    assert.equal(await page.locator('[data-testid="result-image"]').count(), 0);
    assert.equal(await download.getAttribute('href'), downloadHref);
    await settleVisualState(page);
    await recordScreenshot(
      page,
      outputRoot,
      `${PROFILE_ID}-${locale}-narrow-result.png`,
      artifacts
    );
    observations.push(layout);
  }

  return { id: 'long-locale-narrow-result', status: 'passed', observations };
}

async function exerciseBrowserZoom(
  browser: Browser,
  page: Page,
  bundleRoot: string,
  baseUrl: string,
  fixturePath: string,
  outputRoot: string,
  artifacts: Artifact[]
) {
  const userAgent = await page.evaluate(() => navigator.userAgent);
  if (userAgent.includes('Edg/')) {
    return { id: 'browser-zoom-200', status: 'not-run', reason: 'Chrome Settings adapter only' };
  }
  const bundle: unknown = JSON.parse(await readFile(join(bundleRoot, 'bundle.json'), 'utf8'));
  assert(isRecord(bundle), 'Invalid Windows bundle');
  const { mode } = bundle;
  assert(mode === 'desktop' || mode === 'headless-diagnostic', 'Unsupported Windows bundle mode');
  const profilePath = await mkdtemp(join(bundleRoot, ZOOM_PROFILE_PREFIX));
  let zoomContext: import('@playwright/test').BrowserContext | undefined;
  let zoomPage: Page | undefined;
  let settingsPage: Page | undefined;
  let previousZoom: string | undefined;
  let baseline: { devicePixelRatio: number; width: number; scale: number | undefined } | undefined;
  let baselineScreenshot: Awaited<ReturnType<typeof recordChromeZoomScreenshot>> | undefined;
  let result: object | undefined;
  let primaryError: unknown;
  let caught = false;
  let stage = 'launch-owned-chrome';
  let contextClosed = false;
  let profileRemoved = false;
  let zoomRestored = false;
  const cleanupErrors: unknown[] = [];
  const pageErrors: string[] = [];
  try {
    zoomContext = await browser.browserType().launchPersistentContext(profilePath, {
      channel: 'chrome',
      headless: mode === 'headless-diagnostic',
      args: ['--mute-audio'],
      acceptDownloads: true,
      colorScheme: 'light',
      locale: 'en-US',
      reducedMotion: 'reduce',
      viewport: { width: 1280, height: 900 },
    });
    zoomPage = zoomContext.pages()[0] ?? (await zoomContext.newPage());
    zoomPage.on('pageerror', (error) => pageErrors.push(error.message));
    stage = 'load-same-production-bundle';
    const appLoad = await loadApplication(zoomPage, baseUrl);
    assert.equal(
      appLoad.crossOriginIsolated,
      true,
      'Owned Chrome profile lost COOP/COEP isolation'
    );

    stage = 'convert-owned-gif';
    await selectFixture(zoomPage, fixturePath);
    await chooseOption(zoomPage, 'format', 'gif');
    await chooseOption(zoomPage, 'quality', 'low');
    await chooseOption(zoomPage, 'scale', '0.5');
    await zoomPage.locator('[data-testid="convert-button"]').click();
    await proceedIfPrompted(zoomPage);
    await waitForConversionOutcome(zoomPage, CONVERSION_TIMEOUT_MS);
    const toggle = zoomPage.locator('[data-testid="result-preview-toggle"]');
    const download = zoomPage.locator('[data-testid="download-result-button"]');
    await toggle.waitFor({ state: 'visible' });
    assert.equal(
      await toggle.getAttribute('aria-expanded'),
      'false',
      'Reduced-motion GIF started animating in the owned profile'
    );
    assert.equal(await zoomPage.locator('[data-testid="result-image"]').count(), 0);
    const href = await download.getAttribute('href');
    assert(href?.startsWith('blob:'), 'Owned GIF result has no Blob download');

    stage = 'select-arabic-product-locale';
    await zoomPage.locator('[data-testid="language-selector"]').selectOption('ar');
    await zoomPage.waitForFunction(
      () =>
        document.documentElement.lang === 'ar' &&
        document.documentElement.dir === 'rtl' &&
        document.querySelector('[data-testid="result-preview-toggle"]')?.textContent?.trim() ===
          'إظهار المعاينة المتحركة'
    );

    stage = 'set-real-browser-zoom';
    settingsPage = await zoomContext.newPage();
    await settingsPage.goto('chrome://settings/appearance');
    const zoom = settingsPage.locator('select#zoomLevel');
    previousZoom = await zoom.inputValue();
    assert.equal(Number(previousZoom), 1, 'Owned Chrome profile did not start at 100% zoom');
    baseline = await zoomPage.evaluate(() => ({
      devicePixelRatio,
      width: innerWidth,
      scale: visualViewport?.scale,
    }));
    baselineScreenshot = await recordChromeZoomScreenshot(
      zoomPage,
      outputRoot,
      `${PROFILE_ID}-browser-zoom-100.png`,
      artifacts
    );
    await zoom.selectOption('2');
    await zoomPage.bringToFront();
    await zoomPage.waitForFunction(
      (before) =>
        Math.abs(devicePixelRatio / before.devicePixelRatio - 2) < 0.02 &&
        Math.abs(innerWidth / before.width - 0.5) < 0.02 &&
        Math.abs((visualViewport?.scale ?? 0) - 1) < 0.02,
      baseline,
      { timeout: 10_000 }
    );

    stage = 'exercise-zoomed-result';
    assert.equal(await download.getAttribute('href'), href, 'Browser zoom replaced the Blob URL');
    await toggle.focus();
    await zoomPage.keyboard.press('Enter');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    await zoomPage.locator('[data-testid="result-image"]').waitFor({ state: 'visible' });
    await zoomPage.keyboard.press('Space');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    assert.equal(await zoomPage.locator('[data-testid="result-image"]').count(), 0);
    assert.equal(await download.getAttribute('href'), href);
    const observation = await zoomPage.evaluate(() => ({
      devicePixelRatio,
      width: innerWidth,
      height: innerHeight,
      scale: visualViewport?.scale,
      language: document.documentElement.lang,
      direction: document.documentElement.dir,
      horizontalOverflow:
        document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }));
    assert(observation.horizontalOverflow <= 1, '200% browser zoom caused horizontal overflow');
    assert.equal(observation.language, 'ar');
    assert.equal(observation.direction, 'rtl');
    for (const control of [toggle, download]) {
      await control.focus();
      const geometry = await control.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        return {
          left: rect.left,
          right: rect.right,
          width: innerWidth,
          fontSize: Number.parseFloat(getComputedStyle(element).fontSize),
          focused: document.activeElement === element,
        };
      });
      assert(
        geometry.left >= -1 && geometry.right <= geometry.width + 1,
        'A zoomed result control was clipped horizontally'
      );
      assert(geometry.focused && geometry.fontSize >= 12);
    }
    await toggle.scrollIntoViewIfNeeded();
    await download.scrollIntoViewIfNeeded();
    await settleVisualState(zoomPage);
    const screenshotControls = await zoomPage.evaluate(() => {
      const controls = ['result-preview-toggle', 'download-result-button'];
      return controls.map((testId) => {
        const element = document.querySelector(`[data-testid="${testId}"]`);
        const rect = element?.getBoundingClientRect();
        return {
          testId,
          left: rect?.left ?? null,
          right: rect?.right ?? null,
          top: rect?.top ?? null,
          bottom: rect?.bottom ?? null,
          width: rect?.width ?? null,
          height: rect?.height ?? null,
          viewportWidth: innerWidth,
          viewportHeight: innerHeight,
        };
      });
    });
    for (const control of screenshotControls) {
      assert(
        control.width !== null &&
          control.width > 0 &&
          control.height !== null &&
          control.height > 0 &&
          control.left !== null &&
          control.left >= -1 &&
          control.right !== null &&
          control.right <= control.viewportWidth + 1 &&
          control.top !== null &&
          control.top >= -1 &&
          control.bottom !== null &&
          control.bottom <= control.viewportHeight + 1,
        `${control.testId} is outside the zoom screenshot viewport`
      );
    }
    const zoomScreenshot = await recordChromeZoomScreenshot(
      zoomPage,
      outputRoot,
      `${PROFILE_ID}-browser-zoom-200.png`,
      artifacts
    );
    // CDP captures the native surface while Playwright may emulate the page's DPR.
    assert.equal(zoomScreenshot.width, baselineScreenshot.width);
    assert.equal(zoomScreenshot.height, baselineScreenshot.height);

    stage = 'download-zoomed-gif';
    const downloadPromise = zoomPage.waitForEvent('download', { timeout: 30_000 });
    await download.click();
    const browserDownload = await downloadPromise;
    assert(browserDownload.suggestedFilename().toLowerCase().endsWith('.gif'));
    const bytes = await readDownload(browserDownload);
    validateOutput(bytes, 'gif');
    const outputFile = `${PROFILE_ID}-browser-zoom-gif.gif`;
    await writeFile(join(outputRoot, outputFile), bytes);
    artifacts.push({
      kind: 'zoomed-converted-media',
      file: outputFile,
      bytes: bytes.byteLength,
      sha256: sha256(bytes),
    });
    assert.deepEqual(pageErrors, [], 'Owned Chrome result page emitted errors');
    result = {
      id: 'browser-zoom-200',
      status: 'passed',
      factor: 2,
      method: 'owned-persistent-chrome-settings-page',
      baseline,
      observation,
      language: 'ar',
      previewHiddenAfterKeyboard: true,
      screenshotControls,
      baselineScreenshot,
      zoomScreenshot,
      download: { file: outputFile, bytes: bytes.byteLength, sha256: sha256(bytes) },
    };
  } catch (error) {
    primaryError = error;
    caught = true;
  } finally {
    if (previousZoom !== undefined && settingsPage) {
      try {
        await settingsPage.locator('select#zoomLevel').selectOption(previousZoom);
        if (baseline) {
          assert(zoomPage);
          await zoomPage.bringToFront();
          await zoomPage.waitForFunction(
            (before) =>
              Math.abs(devicePixelRatio / before.devicePixelRatio - 1) < 0.02 &&
              Math.abs(innerWidth / before.width - 1) < 0.02 &&
              Math.abs((visualViewport?.scale ?? 0) - 1) < 0.02,
            baseline,
            { timeout: 10_000 }
          );
        }
        zoomRestored = true;
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    if (settingsPage) {
      try {
        await settingsPage.close();
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    if (zoomContext) {
      try {
        await zoomContext.close();
        contextClosed = true;
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    if (contextClosed) {
      try {
        assert.equal(dirname(profilePath), bundleRoot, 'Zoom profile escaped the bundle root');
        assert(
          basename(profilePath).startsWith(ZOOM_PROFILE_PREFIX),
          'Zoom profile is not task-owned'
        );
        await rm(profilePath, { recursive: true, force: false, maxRetries: 3, retryDelay: 100 });
        profileRemoved = true;
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    if (primaryError || cleanupErrors.length) {
      const diagnostic = {
        stage,
        error:
          primaryError === undefined
            ? null
            : primaryError instanceof Error
              ? primaryError.message
              : String(primaryError),
        cleanupErrors: cleanupErrors.map((error) =>
          error instanceof Error ? error.message : String(error)
        ),
        profileName: basename(profilePath),
        contextClosed,
        profileRemoved,
        zoomRestored,
      };
      try {
        await writeFile(
          join(outputRoot, `${PROFILE_ID}-browser-zoom-failure.json`),
          `${JSON.stringify(diagnostic, null, 2)}\n`
        );
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
  }
  if (cleanupErrors.length) {
    throw new AggregateError(
      [primaryError, ...cleanupErrors].filter((error) => error !== undefined),
      'Owned Chrome zoom validation or cleanup failed'
    );
  }
  if (caught) throw primaryError;
  assert(result);
  return { ...result, cleanup: { contextClosed, profileRemoved, zoomRestored } };
}

async function inspectRestoredPreview(page: Page) {
  const preview = page.locator('#selection-preview-video');
  await preview.waitFor({ state: 'visible', timeout: 30_000 });
  await page.waitForFunction(
    () => {
      const video = document.querySelector('#selection-preview-video');
      if (!(video instanceof HTMLVideoElement)) return false;
      const rect = video.getBoundingClientRect();
      return (
        video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
        video.videoWidth > 0 &&
        video.videoHeight > 0 &&
        rect.width > 0 &&
        rect.height > 0 &&
        getComputedStyle(video).opacity === '1'
      );
    },
    undefined,
    { timeout: 10_000 }
  );
  await settleVisualState(page);

  const firstFrame = await preview.evaluate((video) => {
    if (!(video instanceof HTMLVideoElement)) throw new Error('Restored preview is not a video');
    const element = video;
    const rect = element.getBoundingClientRect();
    const canvas = document.createElement('canvas');
    canvas.width = 8;
    canvas.height = 8;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('Restored preview canvas has no 2D context');
    context.drawImage(element, 0, 0, canvas.width, canvas.height);
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
    let opaquePixels = 0;
    for (let index = 3; index < pixels.length; index += 4) {
      if ((pixels[index] ?? 0) > 0) opaquePixels++;
    }
    return {
      currentTime: element.currentTime,
      readyState: element.readyState,
      videoWidth: element.videoWidth,
      videoHeight: element.videoHeight,
      renderedWidth: rect.width,
      renderedHeight: rect.height,
      opacity: getComputedStyle(element).opacity,
      opaquePixels,
    };
  });
  assert(firstFrame.currentTime < 0.05, 'Restored preview did not return to its first frame');
  assert.equal(firstFrame.opacity, '1', 'Restored preview transition did not settle');
  assert.equal(firstFrame.opaquePixels, 64, 'Restored first frame was not drawable');
  assert(firstFrame.videoWidth > 0 && firstFrame.videoHeight > 0);
  assert(firstFrame.renderedWidth > 0 && firstFrame.renderedHeight > 0);

  const knownContentPixels = await preview.evaluate(async (video) => {
    if (!(video instanceof HTMLVideoElement)) throw new Error('Restored preview is not a video');
    const element = video;
    const canvas = document.createElement('canvas');
    canvas.width = 8;
    canvas.height = 8;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('Restored preview canvas has no 2D context');

    const seek = (time: number) =>
      new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error('Restored preview seek timed out')),
          3_000
        );
        const onSeeked = () => {
          clearTimeout(timeout);
          resolve();
        };
        element.addEventListener('seeked', onSeeked, { once: true });
        element.currentTime = time;
      });

    for (let frame = 0; frame < 8; frame++) {
      await seek(0.26 + frame / 120);
      context.drawImage(element, 0, 0, canvas.width, canvas.height);
      const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
      let nonBlackPixels = 0;
      for (let index = 0; index < pixels.length; index += 4) {
        if ((pixels[index] ?? 0) + (pixels[index + 1] ?? 0) + (pixels[index + 2] ?? 0) > 24) {
          nonBlackPixels++;
        }
      }
      // This fixture alternates black and bright frames. Leave the video on
      // the frame whose pixels were verified so the following capture matches
      // the observation rather than an unrelated final black frame.
      if (nonBlackPixels > 0) return nonBlackPixels;
    }
    return 0;
  });
  assert(knownContentPixels > 0, 'Restored preview did not render known non-black fixture content');

  await settleVisualState(page);
  const knownContentTime = await preview.evaluate((video) => {
    if (!(video instanceof HTMLVideoElement)) throw new Error('Restored preview is not a video');
    return video.currentTime;
  });
  return { firstFrame, knownContentPixels, knownContentTime };
}

async function exerciseCancellation(
  page: Page,
  baseUrl: string,
  fixturePath: string,
  outputRoot: string,
  artifacts: Artifact[],
  settings: {
    quality: 'high' | 'medium';
    smartFrameSkip: 'adaptive' | 'off';
    minimumProgress: number;
  } = {
    quality: 'high',
    smartFrameSkip: 'adaptive',
    minimumProgress: 1,
  }
) {
  await loadApplication(page, baseUrl);
  await selectFixture(page, fixturePath);
  await chooseOption(page, 'format', 'gif');
  await chooseOption(page, 'quality', settings.quality);
  await chooseOption(page, 'scale', '1');
  await chooseOption(page, 'smart-frame-skip', settings.smartFrameSkip);
  await page.locator('[data-testid="convert-button"]').click();
  await proceedIfPrompted(page);

  const stop = page.locator('[data-testid="stop-conversion-button"]');
  const result = page.locator('[data-testid="result-section"]');
  const error = page.locator('[data-testid="error-display"]');
  const firstOutcome = await Promise.race([
    stop.waitFor({ state: 'visible', timeout: CANCELLATION_TIMEOUT_MS }).then(() => 'stoppable'),
    result.waitFor({ state: 'visible', timeout: CANCELLATION_TIMEOUT_MS }).then(() => 'completed'),
    error.waitFor({ state: 'visible', timeout: CANCELLATION_TIMEOUT_MS }).then(() => 'error'),
  ]);

  if (firstOutcome === 'completed') {
    return {
      id: 'cancel-high-motion',
      status: 'observed',
      attempted: false,
      effective: false,
      reason: 'conversion-completed-before-stop-control-was-observable',
    };
  }
  if (firstOutcome === 'error') {
    assert.fail(
      `High-motion setup failed: ${(await error.textContent())?.trim() ?? 'unknown error'}`
    );
  }

  const progress = page.locator('[data-testid="dropzone"] [role="progressbar"]');
  const progressOutcome = await Promise.race([
    page
      .waitForFunction(
        (minimumProgress) => {
          const element = document.querySelector('[data-testid="dropzone"] [role="progressbar"]');
          return Number(element?.getAttribute('data-progress')) >= minimumProgress;
        },
        settings.minimumProgress,
        { timeout: CANCELLATION_TIMEOUT_MS }
      )
      .then(() => 'progress'),
    result.waitFor({ state: 'visible', timeout: CANCELLATION_TIMEOUT_MS }).then(() => 'completed'),
    error.waitFor({ state: 'visible', timeout: CANCELLATION_TIMEOUT_MS }).then(() => 'error'),
  ]);
  if (progressOutcome === 'completed') {
    return {
      id: 'cancel-high-motion',
      status: 'observed',
      attempted: false,
      effective: false,
      reason: `conversion-completed-before-progress-${settings.minimumProgress}-was-observable`,
    };
  }
  if (progressOutcome === 'error') {
    assert.fail(
      `High-motion setup failed: ${(await error.textContent())?.trim() ?? 'unknown error'}`
    );
  }
  const progressBeforeCancel = await installCancellationInspector(page);
  assert.equal(Number(await progress.getAttribute('data-progress')), progressBeforeCancel);

  try {
    await stop.click({ timeout: 5_000 });
  } catch (clickError) {
    if (await result.isVisible()) {
      await readCancellationInspector(page);
      return {
        id: 'cancel-high-motion',
        status: 'observed',
        attempted: false,
        effective: false,
        reason: 'conversion-completed-during-stop-click-race',
      };
    }
    throw clickError;
  }

  await page.waitForFunction(
    () => {
      const convert = document.querySelector('[data-testid="convert-button"]');
      const stopButton = document.querySelector('[data-testid="stop-conversion-button"]');
      return convert instanceof HTMLButtonElement && !convert.disabled && !stopButton;
    },
    undefined,
    { timeout: 30_000 }
  );
  assert.equal(
    await result.isVisible(),
    false,
    'Cancelled conversion unexpectedly produced a result'
  );
  const errorVisible = await error.isVisible();
  const errorText = errorVisible ? (await error.textContent())?.trim() : null;
  assert.equal(
    errorVisible,
    false,
    `Cancellation produced an error: ${errorText ?? 'unknown error'}`
  );
  const cancellationUi = await readCancellationInspector(page);
  const cancellationFile = `${PROFILE_ID}-cancellation-state.json`;
  const cancellationBytes = Buffer.from(`${JSON.stringify(cancellationUi, null, 2)}\n`);
  await writeFile(join(outputRoot, cancellationFile), cancellationBytes);
  artifacts.push({
    kind: 'diagnostic',
    file: cancellationFile,
    bytes: cancellationBytes.byteLength,
    sha256: sha256(cancellationBytes),
  });
  assert(cancellationUi, 'Cancellation state was not observable by the UI inspector');
  assert.equal(cancellationUi.sameProgressElement, true);
  const progressAtCancellation = cancellationUi.progressValues[0];
  assert(progressAtCancellation !== undefined);
  assert(Number.isFinite(progressAtCancellation) && progressAtCancellation > 0);
  assert.equal(cancellationUi.progressBeforeClick, progressBeforeCancel);
  assert.equal(cancellationUi.sampleOverflow, false, 'Cancellation progress samples overflowed');
  assert.deepEqual(
    cancellationUi.progressSamples,
    [
      {
        values: [progressAtCancellation],
        ariaValueNow: String(progressAtCancellation),
        sameProgressElement: true,
      },
    ],
    'Progress changed while the UI was cancelling'
  );
  assert.equal(cancellationUi.visibleProgressBarCount, 1);
  assert.equal(cancellationUi.legacyProgressCount, 0);
  assert.equal(cancellationUi.settingsCancel.disabled, true);
  assert.equal(cancellationUi.dropzoneCancel.disabled, true);
  assert.equal(cancellationUi.settingsCancel.label, cancellationUi.stateText);
  assert.equal(cancellationUi.dropzoneCancel.label, cancellationUi.stateText);
  assert.equal(cancellationUi.dropzoneBusy, 'true');
  assert.equal(cancellationUi.progressBusy, 'true');
  assert.equal(cancellationUi.progressAriaValueNow, String(progressAtCancellation));
  assert.equal(cancellationUi.diagnosticsCount, 1);
  assert.equal(cancellationUi.diagnosticsOpen, false);
  assert(
    cancellationUi.diagnosticsSummaryFontSizePx !== null &&
      cancellationUi.diagnosticsSummaryFontSizePx >= 14
  );
  assert(cancellationUi.statusFontSizePx !== null && cancellationUi.statusFontSizePx >= 14);
  const previewRecovery = await inspectRestoredPreview(page);
  await recordScreenshot(page, outputRoot, `${PROFILE_ID}-cancelled.png`, artifacts);
  return {
    id: 'cancel-high-motion',
    status: 'passed',
    attempted: true,
    effective: true,
    progressBeforeCancel,
    progressAtCancellation,
    cancellationUi,
    previewRecovery,
  };
}

async function observeEnvironment(page: Page, browser: Browser) {
  const pageObservation = await page.evaluate(() => {
    let webglRenderer = null;
    try {
      const canvas = document.createElement('canvas');
      const context = canvas.getContext('webgl');
      const extension = context?.getExtension('WEBGL_debug_renderer_info');
      if (context && extension)
        webglRenderer = context.getParameter(extension.UNMASKED_RENDERER_WEBGL);
    } catch {
      // The renderer is diagnostic-only and can be withheld by browser policy.
    }
    return {
      userAgent: navigator.userAgent,
      platform: navigator.platform,
      languages: [...navigator.languages],
      hardwareConcurrency: navigator.hardwareConcurrency,
      deviceMemoryGiB: navigator.deviceMemory ?? null,
      isSecureContext: globalThis.isSecureContext,
      crossOriginIsolated: globalThis.crossOriginIsolated,
      apis: {
        videoDecoder: typeof globalThis.VideoDecoder === 'function',
        videoFrame: typeof globalThis.VideoFrame === 'function',
        webAssembly: typeof globalThis.WebAssembly === 'object',
        sharedArrayBuffer: typeof globalThis.SharedArrayBuffer === 'function',
        offscreenCanvas: typeof globalThis.OffscreenCanvas === 'function',
        imageDecoder: typeof globalThis.ImageDecoder === 'function',
      },
      webglRenderer,
    };
  });
  return {
    browserType: browser.browserType().name(),
    browserVersion: browser.version(),
    ...pageObservation,
    performanceQualification: 'not-measured',
  };
}

async function loadPublicTargets(bundleRoot: string) {
  const path = await validateBundleFile(bundleRoot, PUBLIC_TARGET);
  const config: unknown = JSON.parse(await readFile(path, 'utf8'));
  assert(isRecord(config), 'Invalid public target configuration');
  assert.equal(config.schemaVersion, 1, 'Unsupported public target schema');
  assert(
    Array.isArray(config.targets) && config.targets.length <= 2,
    'Expected at most two public targets'
  );
  const targets: PublicTarget[] = [];
  for (const target of config.targets) {
    assert(isRecord(target), 'Invalid public target');
    assert(typeof target.url === 'string');
    const url = new URL(target.url);
    assert.equal(url.protocol, 'https:', 'Public target must use HTTPS');
    assert(
      url.hostname === 'wasm-motion-converter.pages.dev' ||
        /^[a-z0-9-]+\.wasm-motion-converter\.pages\.dev$/.test(url.hostname),
      'Public target is outside the owned Pages project'
    );
    assert.equal(url.pathname, '/');
    assert.equal(url.search, '');
    assert.equal(url.hash, '');
    assert(
      typeof target.sourceSha === 'string' && /^[a-f0-9]{40}$/.test(target.sourceSha),
      'Public target source SHA is invalid'
    );
    assert(
      typeof target.deploymentId === 'string' && /^[a-f0-9-]{36}$/.test(target.deploymentId),
      'Public target deployment ID is invalid'
    );
    targets.push({
      url: target.url,
      sourceSha: target.sourceSha,
      deploymentId: target.deploymentId,
    });
  }
  return targets;
}

async function exercisePublicTarget(
  browser: Browser,
  target: PublicTarget,
  targetIndex: number,
  fixturePath: string,
  cancellationFixture: string,
  outputRoot: string,
  artifacts: Artifact[]
) {
  const publicDir = `public-${targetIndex + 1}-${target.deploymentId}`;
  const publicRoot = join(outputRoot, publicDir);
  const publicArtifacts: Artifact[] = [];
  let context: BrowserContext | undefined;
  let primaryFailure: unknown;
  let caught = false;
  let closeFailure: unknown;
  const errors: {
    page: string[];
    console: string[];
    request: string[];
    csp: string[];
    uploads: string[];
    external: string[];
  } = {
    page: [],
    console: [],
    request: [],
    csp: [],
    uploads: [],
    external: [],
  };
  const browserInternalRequests: string[] = [];
  const assets = new Map<
    string,
    Promise<
      | {
          url: string;
          status: number;
          headers: Record<string, string>;
          bytes: Buffer;
          error?: never;
        }
      | {
          url: string;
          status: number;
          headers: Record<string, string>;
          error: string;
          bytes?: never;
        }
    >
  >();
  const workers: string[] = [];
  const origin = new URL(target.url).origin;
  const resourceTiming = (subject: Page) =>
    subject.evaluate(() =>
      performance
        .getEntriesByType('resource')
        .filter(
          (entry): entry is PerformanceResourceTiming => entry instanceof PerformanceResourceTiming
        )
        .map((entry) => ({
          name: new URL(entry.name).pathname,
          initiatorType: entry.initiatorType,
          transferSize: entry.transferSize,
          encodedBodySize: entry.encodedBodySize,
          decodedBodySize: entry.decodedBodySize,
        }))
    );
  const captureAssetRequests = () => {
    const ownedContext = context;
    assert(ownedContext);
    const requests: PlaywrightRequest[] = [];
    const onRequest = (request: PlaywrightRequest) => {
      const url = new URL(request.url());
      if (url.origin === origin && /^\/assets\/.*\.(?:js|css|wasm)$/.test(url.pathname))
        requests.push(request);
    };
    ownedContext.on('request', onRequest);
    return async () => {
      ownedContext.off('request', onRequest);
      return Promise.all(
        requests.map(async (request) => {
          const response = await request.response();
          assert(response, `Public asset request had no response: ${request.url()}`);
          return {
            path: new URL(request.url()).pathname,
            resourceType: request.resourceType(),
            status: response.status(),
            sizes: await request.sizes(),
          };
        })
      );
    };
  };
  try {
    await mkdir(publicRoot, { recursive: true });
    context = await browser.newContext({
      acceptDownloads: true,
      locale: 'en-US',
      serviceWorkers: 'block',
      viewport: { width: 1280, height: 900 },
    });
    const page = await context.newPage();
    page.on('worker', (worker) => workers.push(new URL(worker.url()).pathname));
    page.on('pageerror', (error) => errors.page.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.console.push(message.text());
    });
    context.on('requestfailed', (request) => {
      if (request.url().startsWith('blob:') && request.failure()?.errorText === 'net::ERR_ABORTED')
        return;
      errors.request.push(`${request.failure()?.errorText ?? 'unknown'} ${request.url()}`);
    });
    context.on('request', (request) => {
      const url = new URL(request.url());
      if (
        url.protocol === 'edge:' &&
        ['downloads-hub', 'resources', 'fileicon'].includes(url.hostname)
      ) {
        browserInternalRequests.push(`${url.protocol}//${url.hostname}${url.pathname}`);
        return;
      }
      if (!['GET', 'HEAD'].includes(request.method()))
        errors.uploads.push(`${request.method()} ${request.url()}`);
      if (!request.url().startsWith('blob:') && url.origin !== origin)
        errors.external.push(request.url());
    });
    context.on('response', (response) => {
      const path = new URL(response.url()).pathname;
      if (/^\/assets\/.*\.(?:js|css|wasm)$/.test(path)) {
        const snapshot = {
          url: response.url(),
          status: response.status(),
          headers: response.headers(),
        };
        // Preserve bodies before later navigation invalidates their CDP request IDs.
        assets.set(
          path,
          response.body().then(
            (bytes) => ({ ...snapshot, bytes }),
            (error) => ({ ...snapshot, error: String(error) })
          )
        );
      }
    });
    await context.addInitScript(() => {
      globalThis.__wmcPublicViolations = [];
      globalThis.document.addEventListener('securitypolicyviolation', (event) => {
        globalThis.__wmcPublicViolations.push(`${event.effectiveDirective}: ${event.blockedURI}`);
      });
    });
    const metadataResponse = await context.request.get(
      new URL('/deployment-state.json', target.url).href,
      { maxRedirects: 0 }
    );
    assert.equal(metadataResponse.status(), 200, 'Public deployment metadata is unavailable');
    assert.match(
      metadataResponse.headers()['content-type'] ?? '',
      /^application\/json\b/i,
      'Public deployment metadata has the wrong MIME type'
    );
    const metadata: unknown = await metadataResponse.json();
    assertPublicMetadata(metadata);
    assert.equal(metadata.schemaVersion, 1);
    assert.equal(
      metadata.sourceSha,
      target.sourceSha,
      'Public source differs from provider deployment source'
    );
    assert(/^[a-f0-9]{40}$/.test(metadata.treeSha));
    assert(/^[a-f0-9]{40}$/.test(metadata.coreSha));
    assert.equal(metadata.branch, 'master');
    assert.equal(typeof metadata.version, 'string');
    assert(Array.isArray(metadata.files) && metadata.files.length > 0);
    const served: { path: string; size: number; sha256: string }[] = [];
    for (const file of metadata.files) {
      assert(
        typeof file.path === 'string' &&
          !file.path.startsWith('/') &&
          !file.path.split('/').includes('..'),
        'Invalid metadata asset path'
      );
      assert(Number.isSafeInteger(file.size) && file.size >= 0);
      assert(/^[a-f0-9]{64}$/.test(file.sha256));
      const response: APIResponse = await context.request.get(
        pagesFileUrl(target.url, file.path).href,
        {
          maxRedirects: 0,
        }
      );
      assert.equal(response.status(), 200, `Public asset ${file.path} did not return 200`);
      const bytes = await response.body();
      assert.equal(bytes.byteLength, file.size, `Public asset size differs: ${file.path}`);
      assert.equal(sha256(bytes), file.sha256, `Public asset bytes differ: ${file.path}`);
      served.push({ path: file.path, size: bytes.byteLength, sha256: sha256(bytes) });
    }
    const representative = metadata.files.find((file) => file.path.endsWith('.js'));
    assert(representative, 'Public metadata contains no JavaScript asset');
    const representativeUrl = pagesFileUrl(target.url, representative.path).href;
    const initialAsset = await context.request.get(representativeUrl);
    assert.equal(initialAsset.status(), 200);
    assert.match(initialAsset.headers()['cache-control'] ?? '', /\bimmutable\b/i);
    const etag = initialAsset.headers().etag;
    assert(etag, 'Public asset has no ETag for conditional revalidation');
    const revalidatedAsset = await context.request.get(representativeUrl, {
      headers: { 'If-None-Match': etag },
    });
    assert.equal(revalidatedAsset.status(), 304, 'Public asset did not preserve ETag revalidation');
    for (const extension of ['js', 'css', 'wasm']) {
      const missing: APIResponse = await context.request.get(
        new URL(`/assets/missing-289.${extension}`, target.url).href
      );
      assert.equal(missing.status(), 404, `Missing ${extension} asset was not a 404`);
      assert(
        !/\bimmutable\b/i.test(missing.headers()['cache-control'] ?? ''),
        `Missing ${extension} asset received immutable caching`
      );
    }
    const document = await page.goto(target.url);
    assert.equal(document?.status(), 200);
    assert.match(document.headers()['content-type'] ?? '', /^text\/html\b/i);
    assert.equal(document.headers()['cross-origin-opener-policy'], 'same-origin');
    assert.equal(document.headers()['cross-origin-embedder-policy'], 'require-corp');
    await page.locator('[data-testid="choose-file-button"]').waitFor({ state: 'visible' });
    await page.waitForLoadState('networkidle');
    assert.equal(await page.evaluate(() => crossOriginIsolated), true);
    await recordScreenshot(page, publicRoot, 'initial.png', publicArtifacts);
    const timing = () =>
      page.evaluate(() =>
        performance
          .getEntriesByType('resource')
          .filter(
            (entry): entry is PerformanceResourceTiming =>
              entry instanceof PerformanceResourceTiming && entry.name.endsWith('.js')
          )
          .map((entry) => ({
            name: new URL(entry.name).pathname,
            transferSize: entry.transferSize,
            encodedBodySize: entry.encodedBodySize,
            decodedBodySize: entry.decodedBodySize,
          }))
      );
    const cold = await timing();
    const coldPositive = cold.filter((entry) => entry.transferSize > 0);
    assert(coldPositive.length > 0, 'Public cold load has no positive JS transfer timing');
    assert(
      coldPositive.reduce((sum, entry) => sum + entry.transferSize, 0) < 150_000,
      'Public cold JS transfer exceeded the unchanged 150000-byte budget'
    );
    await page.reload();
    await page.locator('[data-testid="choose-file-button"]').waitFor({ state: 'visible' });
    await page.waitForLoadState('networkidle');
    const warm = await timing();

    await selectFixture(page, fixturePath);
    await chooseOption(page, 'format', 'gif');
    await chooseOption(page, 'quality', 'low');
    await chooseOption(page, 'scale', '0.5');
    await page.evaluate(() => performance.clearResourceTimings());
    const finishGifRequests = captureAssetRequests();
    await page.locator('[data-testid="convert-button"]').click();
    await proceedIfPrompted(page);
    await waitForConversionOutcome(page, CONVERSION_TIMEOUT_MS);
    const [gifDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('[data-testid="download-result-button"]').click(),
    ]);
    const gifBytes = await readDownload(gifDownload);
    validateOutput(gifBytes, 'gif');
    assert(workers.length > 0, 'Public GIF conversion never started a module worker');
    await page.waitForLoadState('networkidle');
    const firstGifTraffic = {
      pageResourceTiming: await resourceTiming(page),
      networkAssetRequests: await finishGifRequests(),
    };
    assert(
      firstGifTraffic.networkAssetRequests.some((request) => workers.includes(request.path)),
      'Public GIF traffic did not record its module worker request'
    );
    await recordScreenshot(page, publicRoot, 'gif-result.png', publicArtifacts);

    await loadApplication(page, target.url);
    const documentIdentity = await page.evaluate(() => performance.timeOrigin);
    const budgetFixture = makeMp4BudgetFixture(await readFile(fixturePath));
    await page.locator('[data-testid="file-input"]').setInputFiles({
      name: 'public-invalid.mp4',
      mimeType: 'video/mp4',
      buffer: budgetFixture.bytes,
    });
    await waitForMp4SampleBudgetError(page);
    await page
      .locator(
        '[data-testid="error-select-different-button"], [data-testid="error-select-different-fallback-button"]'
      )
      .click();
    await selectFixture(page, fixturePath);
    assert.equal(
      await page.evaluate(() => performance.timeOrigin),
      documentIdentity,
      'Public invalid-input recovery reloaded the document'
    );
    const cancellation = await exerciseCancellation(
      page,
      target.url,
      cancellationFixture,
      publicRoot,
      publicArtifacts
    );
    assert.equal(
      cancellation.effective,
      true,
      'Public cancellation did not stop active conversion'
    );

    const wasmPage = await context.newPage();
    wasmPage.on('pageerror', (error) => errors.page.push(error.message));
    wasmPage.on('console', (message) => {
      if (message.type() === 'error') errors.console.push(message.text());
    });
    await wasmPage.addInitScript(() => {
      Object.defineProperty(OffscreenCanvas.prototype, 'convertToBlob', {
        configurable: true,
        value: undefined,
      });
      Object.defineProperty(globalThis, 'Worker', {
        configurable: true,
        value: class UnavailableWorker {
          constructor() {
            throw new DOMException('Force WASM fallback', 'NotSupportedError');
          }
        },
      });
    });
    await loadApplication(wasmPage, target.url);
    await selectFixture(wasmPage, fixturePath);
    await chooseOption(wasmPage, 'format', 'webp');
    await chooseOption(wasmPage, 'quality', 'low');
    await chooseOption(wasmPage, 'scale', '0.5');
    await wasmPage.evaluate(() => performance.clearResourceTimings());
    const finishWebpRequests = captureAssetRequests();
    await wasmPage.locator('[data-testid="convert-button"]').click();
    await proceedIfPrompted(wasmPage);
    await waitForConversionOutcome(wasmPage, CONVERSION_TIMEOUT_MS);
    const [webpDownload] = await Promise.all([
      wasmPage.waitForEvent('download'),
      wasmPage.locator('[data-testid="download-result-button"]').click(),
    ]);
    const webpBytes = await readDownload(webpDownload);
    validateOutput(webpBytes, 'webp');
    await wasmPage.waitForLoadState('networkidle');
    await recordScreenshot(wasmPage, publicRoot, 'webp-wasm-result.png', publicArtifacts);
    const firstWebpTraffic = {
      pageResourceTiming: await resourceTiming(wasmPage),
      networkAssetRequests: await finishWebpRequests(),
    };
    const wasmAssets = [...assets.entries()].filter(([path]) => path.endsWith('.wasm'));
    assert(wasmAssets.length > 0, 'Public WebP fallback loaded no WASM');
    assert(
      firstWebpTraffic.networkAssetRequests.some((request) => request.path.endsWith('.wasm')),
      'Public WebP traffic did not record its WASM request'
    );
    for (const [path, pending] of assets) {
      const response = await pending;
      assert('bytes' in response, `Executable ${path} body capture failed: ${response.error}`);
      assert.equal(response.status, 200, `Executable ${response.url} status`);
      const type = path.endsWith('.wasm')
        ? /^application\/wasm\b/i
        : path.endsWith('.css')
          ? /^text\/css\b/i
          : /^(?:text|application)\/javascript\b/i;
      assert.match(response.headers['content-type'] ?? '', type, `Executable ${path} MIME`);
      const bytes = response.bytes;
      assert(bytes.length > 0, `Executable ${path} has no body`);
      assert(
        !/^\s*<!doctype html/i.test(bytes.subarray(0, 256).toString('utf8')),
        `Executable ${path} is an HTML fallback`
      );
      if (path.endsWith('.wasm')) {
        assert.equal(bytes.subarray(0, 4).toString('hex'), '0061736d', 'WASM magic is invalid');
        await wasmPage.evaluate(
          async (value) => WebAssembly.compile(new Uint8Array(value)),
          [...bytes]
        );
      }
    }
    errors.csp = [
      ...(await page.evaluate(() => globalThis.__wmcPublicViolations)),
      ...(await wasmPage.evaluate(() => globalThis.__wmcPublicViolations)),
    ];
    assert.deepEqual(errors, {
      page: [],
      console: [],
      request: [],
      csp: [],
      uploads: [],
      external: [],
    });
    artifacts.push(
      ...publicArtifacts.map((artifact) => ({
        ...artifact,
        file: `${publicDir}-${artifact.file}`,
      }))
    );
    return {
      id: 'public-source-bound-smoke',
      status: 'passed',
      deploymentId: target.deploymentId,
      url: target.url,
      sourceSha: target.sourceSha,
      metadata: {
        treeSha: metadata.treeSha,
        coreSha: metadata.coreSha,
        version: metadata.version,
        files: served,
      },
      coldJs: cold,
      warmJs: warm,
      firstGifTraffic,
      firstWebpTraffic,
      workerPaths: workers,
      wasmPaths: wasmAssets.map(([path]) => path),
      cancellation,
      gif: { bytes: gifBytes.length, sha256: sha256(gifBytes) },
      webp: { bytes: webpBytes.length, sha256: sha256(webpBytes) },
      browserInternalRequests,
    };
  } catch (error) {
    primaryFailure = error;
    caught = true;
    throw error;
  } finally {
    try {
      await context?.close();
    } catch (error) {
      closeFailure = error;
    }
    await writeFile(
      join(publicRoot, 'diagnostics.json'),
      JSON.stringify(
        {
          target: target.url,
          sourceSha: target.sourceSha,
          deploymentId: target.deploymentId,
          errors,
          observedAssets: [...assets.keys()],
          workers,
          browserInternalRequests,
          failure: primaryFailure ? String(primaryFailure) : null,
          cleanupErrors: closeFailure ? [String(closeFailure)] : [],
        },
        null,
        2
      )
    ).catch(() => {});
    // The shared guest collector reads flat output files, including failures.
    // Keep each target's namespace while preserving every generated byte.
    const files = await readdir(publicRoot, { withFileTypes: true });
    assert(
      files.every((file) => file.isFile()),
      'Public evidence contains a nested directory'
    );
    for (const file of files) {
      await rename(join(publicRoot, file.name), join(outputRoot, `${publicDir}-${file.name}`));
    }
    await rmdir(publicRoot);
    // Cleanup failure is raised only when no primary failure exists.
    if (closeFailure && !caught) throw closeFailure;
  }
}

/** Run the WMC Windows stable-browser acceptance profile. */
type MediaNetworkDiagnostics = {
  pageErrors: string[];
  consoleErrors: string[];
  failedRequests: { url: string; error: string }[];
  failedResponses: { status: number; url: string }[];
};
type MediaProfileFailure = { error: unknown };

function describeMediaFailure(error: unknown): string {
  try {
    return String(error).slice(0, 1000);
  } catch {
    return 'Unprintable thrown value';
  }
}

async function writeMediaNetworkDiagnostics(
  outputRoot: string,
  diagnostics: MediaNetworkDiagnostics,
  failure: MediaProfileFailure | undefined,
  cleanupErrors: string[]
): Promise<void> {
  await writeFile(
    join(outputRoot, 'network-diagnostics.json'),
    JSON.stringify(
      {
        ...diagnostics,
        primaryError: failure ? describeMediaFailure(failure.error) : null,
        cleanupErrors,
      },
      null,
      2
    )
  );
}

export async function assertMediaNetworkDiagnostics(
  outputRoot: string,
  diagnostics: MediaNetworkDiagnostics
): Promise<void> {
  await writeMediaNetworkDiagnostics(outputRoot, diagnostics, undefined, []);
  const { pageErrors, consoleErrors, failedRequests, failedResponses } = diagnostics;
  assert.deepEqual(pageErrors, [], `Unhandled page errors: ${pageErrors.join(' | ')}`);
  assert.deepEqual(consoleErrors, [], `Console errors: ${consoleErrors.join(' | ')}`);
  assert.deepEqual(failedRequests, [], `Failed requests: ${JSON.stringify(failedRequests)}`);
  assert.deepEqual(
    failedResponses,
    [],
    `Failed HTTP responses: ${JSON.stringify(failedResponses)}`
  );
}

/** Finish this profile's owned resources without replacing its original failure. */
export async function finishMediaProfile({
  context,
  server,
  outputRoot,
  diagnostics,
  failure,
}: {
  context: Pick<BrowserContext, 'close'> | undefined;
  server: Server | undefined;
  outputRoot: string;
  diagnostics: MediaNetworkDiagnostics;
  failure: MediaProfileFailure | undefined;
}): Promise<void> {
  const cleanupErrors: string[] = [];
  try {
    await context?.close();
  } catch (error) {
    cleanupErrors.push(`context close: ${describeMediaFailure(error)}`);
  }
  try {
    if (server) await closeServer(server);
  } catch (error) {
    cleanupErrors.push(`server close: ${describeMediaFailure(error)}`);
  }
  try {
    await writeMediaNetworkDiagnostics(outputRoot, diagnostics, failure, cleanupErrors);
  } catch (error) {
    cleanupErrors.push(`diagnostics write: ${describeMediaFailure(error)}`);
  }
  if (failure) throw failure.error;
  if (cleanupErrors.length) throw new Error(cleanupErrors.join('; '));
}

async function finishMotionProfile({
  context,
  server,
  output,
  evidencePath,
  result,
  assetRequests,
  wasmAssetRequests,
  failed,
  failure,
}: {
  context: BrowserContext | undefined;
  server: Server;
  output: string;
  evidencePath: string;
  result: Record<string, unknown>;
  assetRequests: () => { paths: string[]; overflow: boolean };
  wasmAssetRequests: () => { paths: string[]; overflow: boolean };
  failed: boolean;
  failure: unknown;
}) {
  const cleanupErrors: { stage: string; error: string }[] = [];
  const cleanupReasons: unknown[] = [];
  const attempt = async (stage: string, action: () => Promise<unknown>) => {
    try {
      await action();
    } catch (error) {
      cleanupErrors.push({ stage, error: describeMediaFailure(error) });
      cleanupReasons.push(error);
      result.status = 'failed';
    }
  };
  await attempt('context close', async () => context?.close());
  await attempt('server close', async () => closeServer(server));
  result.staticServerJsAssetRequests = assetRequests();
  result.staticServerWasmAssetRequests = wasmAssetRequests();
  if (failed || cleanupErrors.length) result.status = 'failed';
  result.cleanupErrors = cleanupErrors;
  await attempt('evidence directory', async () => mkdir(output, { recursive: true }));
  if (cleanupErrors.length) result.status = 'failed';
  const writeEvidence = () => writeFile(evidencePath, `${JSON.stringify(result, null, 2)}\n`);
  const priorErrors = cleanupErrors.length;
  await attempt('evidence write', writeEvidence);
  if (cleanupErrors.length > priorErrors)
    await attempt('evidence write failure sidecar', () =>
      writeFile(`${evidencePath}.write-failure.json`, `${JSON.stringify(result, null, 2)}\n`, {
        flag: 'wx',
      })
    );
  if (cleanupErrors.length)
    throw new AggregateError(
      [...(failed ? [failure] : []), ...cleanupReasons],
      'Motion validation or owned cleanup failed'
    );
  if (failed) throw failure;
}

type OwnedCancellationSetting = {
  id: 'primary' | 'default' | 'small';
  workload: MotionWorkload;
  quality: 'low' | 'medium';
  scale: 1 | 0.75;
  smartFrameSkip: 'low' | 'off';
};

async function exerciseOwnedCancellationCase(
  page: Page,
  baseUrl: string,
  setting: OwnedCancellationSetting,
  fallback: boolean,
  wasmAsset: MotionWasmAsset | null
) {
  await loadApplication(page, baseUrl);
  await selectFixture(page, setting.workload.fixture);
  await chooseMotionOption(page, 'format', 'gif');
  await chooseMotionOption(page, 'quality', setting.quality);
  await chooseMotionOption(page, 'scale', String(setting.scale));
  await chooseMotionOption(page, 'smart-frame-skip', setting.smartFrameSkip);
  await page.evaluate(
    ({ fallback, wasmPath, wasmSha256, smallGeometry, nativeGeometry }) => {
      const observed = Reflect.get(globalThis, '__wmcMotionObserver') as {
        workers: {
          starts: { requestId: string; options: { format?: string } }[];
          completes: unknown[];
          errors: unknown[];
          url: string;
        }[];
        workerConstructionFailures: unknown[];
        onConversionWorkerMessage: ((message: unknown) => void) | null;
      };
      const state: {
        clicked: boolean;
        progress: number | null;
        route: 'worker' | 'main-thread-fallback' | null;
        atMs: number | null;
        completedBeforeClick: boolean;
        completesBeforeClick: number;
        method:
          | 'dom-progress'
          | 'worker-progress'
          | 'native-readback'
          | 'native-retained-init'
          | null;
        nativeRetainedInit: {
          length: number;
          status: number;
          abi: number;
          memoryBytes: number;
          workerClockMs: number;
          workerUrl: string;
          sourceAssetSha256: string;
        } | null;
        rawProgress: {
          requestId: string;
          phase: string;
          percent: number;
          currentFrame: number;
          encodedFrames: number | null;
        } | null;
        rawProgressLog: {
          phase: string;
          percent: number;
          currentFrame: number;
          encodedFrames: number | null;
        }[];
        rawProgressOverflow: number;
        qualifiedReadbacks: number;
        copyToReadbacks: number;
        canvasReadbacks: number;
        copyToFormats: Record<string, number>;
        stopTaskScheduled: boolean;
        stopTaskRan: boolean;
        wasmResourceSeenAtClick: boolean;
        priorCompletedFramesLowerBound: number;
        copyToHookInstalled: boolean;
        canvasHookInstalled: boolean;
        canvasDrawHookInstalled: boolean;
      } = {
        clicked: false,
        progress: null,
        route: null,
        atMs: null,
        completedBeforeClick: false,
        completesBeforeClick: 0,
        method: null,
        nativeRetainedInit: null,
        rawProgress: null,
        rawProgressLog: [],
        rawProgressOverflow: 0,
        qualifiedReadbacks: 0,
        copyToReadbacks: 0,
        canvasReadbacks: 0,
        copyToFormats: {},
        stopTaskScheduled: false,
        stopTaskRan: false,
        wasmResourceSeenAtClick: false,
        priorCompletedFramesLowerBound: 0,
        copyToHookInstalled: false,
        canvasHookInstalled: false,
        canvasDrawHookInstalled: false,
      };
      const resourceSeen = () =>
        wasmPath !== null &&
        performance
          .getEntriesByType('resource')
          .some((entry) => new URL(entry.name).pathname === wasmPath);
      const visible = (element: Element | null) =>
        element instanceof HTMLElement && element.getClientRects().length > 0;
      const routeReady = () =>
        fallback
          ? observed.workerConstructionFailures.length === 1 && resourceSeen()
          : observed.workers.some((worker) =>
              worker.starts.some((start) => start.options.format === 'gif')
            );
      const stopControl = () => {
        const stop = document.querySelector<HTMLButtonElement>(
          '[data-testid="stop-conversion-button"]'
        );
        return stop && !stop.disabled && visible(stop) ? stop : null;
      };
      const markCompleted = () => {
        if (state.clicked || state.completedBeforeClick) return;
        state.completedBeforeClick = true;
        mutation.disconnect();
        resource.disconnect();
        observed.onConversionWorkerMessage = null;
      };
      const clickStop = (method: NonNullable<typeof state.method>, progress: number | null) => {
        if (state.clicked || state.completedBeforeClick || !routeReady()) return false;
        const stop = stopControl();
        if (!stop) return false;
        state.clicked = true;
        state.progress = progress;
        state.route = fallback ? 'main-thread-fallback' : 'worker';
        state.method = method;
        state.atMs = performance.now();
        state.wasmResourceSeenAtClick = resourceSeen();
        mutation.disconnect();
        resource.disconnect();
        observed.onConversionWorkerMessage = null;
        stop.click();
        return true;
      };
      const check = () => {
        if (state.clicked || state.completedBeforeClick) return;
        if (
          visible(document.querySelector('[data-testid="result-section"]')) ||
          visible(document.querySelector('[data-testid="error-display"]'))
        ) {
          markCompleted();
          return;
        }
        const progress = Number(
          document
            .querySelector('[data-testid="dropzone"] [role="progressbar"]')
            ?.getAttribute('data-progress')
        );
        if (progress >= 74 && progress < 100 && clickStop('dom-progress', progress)) return;
        if (smallGeometry && state.qualifiedReadbacks >= 3 && routeReady() && stopControl())
          scheduleNativeStop();
      };
      function scheduleNativeStop() {
        if (state.stopTaskScheduled || state.clicked || state.completedBeforeClick) return;
        state.stopTaskScheduled = true;
        const run = () => {
          state.stopTaskRan = true;
          if (
            visible(document.querySelector('[data-testid="result-section"]')) ||
            visible(document.querySelector('[data-testid="error-display"]'))
          ) {
            markCompleted();
            return;
          }
          clickStop('native-readback', null);
        };
        const scheduler = Reflect.get(globalThis, 'scheduler') as
          | {
              postTask?: (
                task: () => void,
                options: { priority: 'user-blocking' }
              ) => Promise<unknown>;
            }
          | undefined;
        if (typeof scheduler?.postTask === 'function') {
          try {
            void scheduler.postTask(run, { priority: 'user-blocking' }).catch(() => {
              setTimeout(run, 0);
            });
            return;
          } catch {
            // A native task failure uses the ordinary next-task fallback.
          }
        }
        setTimeout(run, 0);
      }
      observed.onConversionWorkerMessage = (message: unknown) => {
        if (
          fallback ||
          state.clicked ||
          state.completedBeforeClick ||
          !message ||
          typeof message !== 'object' ||
          !('type' in message)
        )
          return;
        const requestId = 'requestId' in message ? String(message.requestId) : '';
        const activeRequest = observed.workers
          .flatMap((worker) => worker.starts)
          .find((start) => start.options.format === 'gif')?.requestId;
        if (!activeRequest || requestId !== activeRequest) return;
        if (message.type === 'complete' || message.type === 'error') {
          if (message.type === 'complete') state.completesBeforeClick++;
          markCompleted();
          return;
        }
        if (message.type !== 'progress') return;
        const raw = message as Record<string, unknown>;
        const percent = raw.percent;
        const currentFrame = raw.currentFrame;
        const encoded = raw.encodedFrames;
        const phase = raw.phase;
        if (
          !Number.isFinite(percent) ||
          !Number.isFinite(currentFrame) ||
          typeof phase !== 'string'
        )
          return;
        const entry = {
          phase,
          percent: Number(percent),
          currentFrame: Number(currentFrame),
          encodedFrames: typeof encoded === 'number' && Number.isFinite(encoded) ? encoded : null,
        };
        if (state.rawProgressLog.length < 24) state.rawProgressLog.push(entry);
        else state.rawProgressOverflow++;
        // The worker's decode-only range ends at 73. A clamped 74+ message
        // therefore follows actual encoding even if the phase reads decoding.
        if (
          (phase === 'decoding' || phase === 'encoding') &&
          entry.percent >= 74 &&
          entry.percent < 100 &&
          entry.currentFrame > 0 &&
          (entry.encodedFrames === null || entry.encodedFrames > 0)
        ) {
          state.rawProgress = { requestId, ...entry };
          clickStop('worker-progress', entry.percent);
        }
      };
      const seenFrames = new WeakSet<VideoFrame>();
      const onReadback = (kind: 'copyTo' | 'canvas', format?: string) => {
        if (
          !smallGeometry ||
          state.clicked ||
          state.completedBeforeClick ||
          !routeReady() ||
          !stopControl()
        )
          return;
        state.qualifiedReadbacks++;
        if (kind === 'copyTo') {
          state.copyToReadbacks++;
          if (format) state.copyToFormats[format] = (state.copyToFormats[format] ?? 0) + 1;
        } else state.canvasReadbacks++;
        state.priorCompletedFramesLowerBound = Math.max(0, state.qualifiedReadbacks - 2);
        if (state.qualifiedReadbacks >= 3) scheduleNativeStop();
      };
      const nativeCopyTo = typeof VideoFrame === 'function' ? VideoFrame.prototype.copyTo : null;
      const canvasPrototype =
        typeof OffscreenCanvasRenderingContext2D === 'function'
          ? OffscreenCanvasRenderingContext2D.prototype
          : null;
      const nativeCanvasRead = canvasPrototype?.getImageData;
      const nativeCanvasDraw = canvasPrototype?.drawImage;
      const drawnSources = new WeakMap<OffscreenCanvasRenderingContext2D, object>();
      const seenCanvasSources = new WeakSet<object>();
      if (smallGeometry && nativeCopyTo) {
        const observedCopyTo = function (
          this: VideoFrame,
          ...args: Parameters<VideoFrame['copyTo']>
        ) {
          const options = args[1];
          const rect = options?.rect;
          const layout = options?.layout;
          const format = options?.format;
          const exact =
            rect?.x === 0 &&
            rect.y === 0 &&
            rect.width === smallGeometry.width &&
            rect.height === smallGeometry.height &&
            layout?.length === 1 &&
            layout[0]?.offset === 0 &&
            layout[0]?.stride === smallGeometry.width * 4 &&
            (format === 'RGBX' || format === 'RGBA' || format === 'BGRA' || format === 'BGRX');
          const result = nativeCopyTo.apply(this, args);
          if (exact) {
            void result.then(
              () => {
                if (seenFrames.has(this)) return;
                seenFrames.add(this);
                onReadback('copyTo', format);
              },
              () => {
                /* A failed native layout can fall back to Canvas. */
              }
            );
          }
          return result;
        };
        try {
          VideoFrame.prototype.copyTo = observedCopyTo;
          state.copyToHookInstalled = VideoFrame.prototype.copyTo === observedCopyTo;
        } catch {
          // An immutable native prototype leaves this path unobserved.
        }
      }
      if (smallGeometry) {
        if (canvasPrototype && nativeCanvasDraw)
          try {
            const observedCanvasDraw = function (
              this: OffscreenCanvasRenderingContext2D,
              ...args: unknown[]
            ) {
              const result = (nativeCanvasDraw as (...values: unknown[]) => void).apply(this, args);
              if (
                this.canvas.width === smallGeometry.width &&
                this.canvas.height === smallGeometry.height &&
                args[0] &&
                typeof args[0] === 'object'
              )
                drawnSources.set(this, args[0]);
              return result;
            };
            canvasPrototype.drawImage = observedCanvasDraw as typeof nativeCanvasDraw;
            state.canvasDrawHookInstalled = canvasPrototype.drawImage === observedCanvasDraw;
          } catch {
            // Leave native drawing untouched when the prototype is immutable.
          }
        if (canvasPrototype && nativeCanvasRead)
          try {
            const observedCanvasRead = function (
              this: OffscreenCanvasRenderingContext2D,
              ...args: Parameters<OffscreenCanvasRenderingContext2D['getImageData']>
            ) {
              const image = nativeCanvasRead.apply(this, args);
              const source = drawnSources.get(this);
              if (
                this.canvas.width === smallGeometry.width &&
                this.canvas.height === smallGeometry.height &&
                args[0] === 0 &&
                args[1] === 0 &&
                args[2] === smallGeometry.width &&
                args[3] === smallGeometry.height &&
                source &&
                !seenCanvasSources.has(source) &&
                !(
                  typeof VideoFrame === 'function' &&
                  source instanceof VideoFrame &&
                  seenFrames.has(source)
                )
              ) {
                seenCanvasSources.add(source);
                onReadback('canvas');
              }
              return image;
            };
            canvasPrototype.getImageData = observedCanvasRead;
            state.canvasHookInstalled = canvasPrototype.getImageData === observedCanvasRead;
          } catch {
            // An immutable native prototype leaves this path unobserved.
          }
      }
      const mutation = new MutationObserver(check);
      const resource = new PerformanceObserver(check);
      mutation.observe(document, { subtree: true, childList: true, attributes: true });
      resource.observe({ type: 'resource', buffered: true });
      Reflect.set(globalThis, '__wmcOwnedCancellation', state);
      Reflect.set(globalThis, '__wmcOwnedCancellationNativeStop', (evidence: unknown) => {
        if (fallback || !nativeGeometry || !evidence || typeof evidence !== 'object')
          return { clicked: false, reason: 'native-evidence-unavailable' };
        const native = evidence as Record<string, unknown>;
        const workers = observed.workers.filter((worker) =>
          worker.starts.some((start) => start.options.format === 'gif')
        );
        if (
          workers.length !== 1 ||
          workers[0]!.starts.length !== 1 ||
          workers[0]!.completes.length !== 0 ||
          workers[0]!.errors.length !== 0 ||
          typeof wasmSha256 !== 'string' ||
          native.length !== nativeGeometry.width * nativeGeometry.height * 4 ||
          native.status !== 0 ||
          native.abi !== 3 ||
          typeof native.memoryBytes !== 'number' ||
          native.memoryBytes < nativeGeometry.width * nativeGeometry.height * 4 ||
          typeof native.workerClockMs !== 'number' ||
          !Number.isFinite(native.workerClockMs) ||
          native.workerUrl !== workers[0]!.url ||
          native.sourceAssetSha256 !== wasmSha256 ||
          visible(document.querySelector('[data-testid="result-section"]')) ||
          visible(document.querySelector('[data-testid="error-display"]'))
        )
          return { clicked: false, reason: 'native-evidence-or-active-worker-mismatch' };
        state.nativeRetainedInit = {
          length: nativeGeometry.width * nativeGeometry.height * 4,
          status: 0,
          abi: 3,
          memoryBytes: native.memoryBytes,
          workerClockMs: native.workerClockMs,
          workerUrl: workers[0]!.url,
          sourceAssetSha256: wasmSha256,
        };
        const clicked = clickStop('native-retained-init', null);
        return { clicked, reason: clicked ? 'native-retained-init-observed' : 'stop-unavailable' };
      });
      Reflect.set(globalThis, '__wmcOwnedCancellationDisarm', () => {
        mutation.disconnect();
        resource.disconnect();
        observed.onConversionWorkerMessage = null;
        Reflect.deleteProperty(globalThis, '__wmcOwnedCancellationNativeStop');
        if (smallGeometry) {
          if (state.copyToHookInstalled && nativeCopyTo) VideoFrame.prototype.copyTo = nativeCopyTo;
          if (state.canvasHookInstalled && canvasPrototype && nativeCanvasRead)
            canvasPrototype.getImageData = nativeCanvasRead;
          if (state.canvasDrawHookInstalled && canvasPrototype && nativeCanvasDraw)
            canvasPrototype.drawImage = nativeCanvasDraw;
        }
      });
      check();
    },
    {
      fallback,
      wasmPath: wasmAsset?.path ?? null,
      wasmSha256: wasmAsset?.sha256 ?? null,
      smallGeometry:
        fallback && setting.id === 'small'
          ? { width: setting.workload.width, height: setting.workload.height }
          : null,
      nativeGeometry:
        !fallback && setting.id === 'small'
          ? { width: setting.workload.width, height: setting.workload.height }
          : null,
    }
  );
  const nativeProbe =
    !fallback && setting.id === 'small' && wasmAsset
      ? await armGifNativeInitProbe(page, wasmAsset.sha256, (evidence) =>
          page.evaluate((nativeEvidence) => {
            const stop = Reflect.get(globalThis, '__wmcOwnedCancellationNativeStop') as
              | ((value: unknown) => { clicked: boolean; reason: string })
              | undefined;
            return stop?.(nativeEvidence) ?? { clicked: false, reason: 'native-stop-disarmed' };
          }, evidence)
        )
      : null;
  const observeTrigger = async () => {
    await page.locator('[data-testid="convert-button"]').click();
    await proceedIfPrompted(page);
    const observedOutcome = await page
      .waitForFunction(
        () => {
          const state = Reflect.get(globalThis, '__wmcOwnedCancellation') as {
            clicked: boolean;
            completedBeforeClick: boolean;
          };
          return state.clicked || state.completedBeforeClick;
        },
        undefined,
        { timeout: CANCELLATION_TIMEOUT_MS }
      )
      .then(
        () => true,
        (error: unknown) => {
          if (error instanceof Error && error.name === 'TimeoutError') return false;
          throw error;
        }
      );
    const trigger = await page.evaluate(
      () =>
        Reflect.get(globalThis, '__wmcOwnedCancellation') as {
          clicked: boolean;
          progress: number | null;
          route: 'worker' | 'main-thread-fallback' | null;
          atMs: number | null;
          completedBeforeClick: boolean;
          completesBeforeClick: number;
          method:
            | 'dom-progress'
            | 'worker-progress'
            | 'native-readback'
            | 'native-retained-init'
            | null;
          nativeRetainedInit: {
            length: number;
            status: number;
            abi: number;
            memoryBytes: number;
            workerClockMs: number;
            workerUrl: string;
            sourceAssetSha256: string;
          } | null;
          rawProgress: {
            phase: string;
            percent: number;
            currentFrame: number;
            encodedFrames: number | null;
          } | null;
          rawProgressLog: unknown[];
          rawProgressOverflow: number;
          qualifiedReadbacks: number;
          copyToReadbacks: number;
          canvasReadbacks: number;
          copyToFormats: Record<string, number>;
          stopTaskScheduled: boolean;
          stopTaskRan: boolean;
          wasmResourceSeenAtClick: boolean;
          priorCompletedFramesLowerBound: number;
          copyToHookInstalled: boolean;
          canvasHookInstalled: boolean;
          canvasDrawHookInstalled: boolean;
        }
    );
    return { observedOutcome, trigger };
  };
  let observed: Awaited<ReturnType<typeof observeTrigger>> | null = null;
  let observationError: unknown;
  let observationFailed = false;
  try {
    observed = await observeTrigger();
  } catch (error) {
    observationFailed = true;
    observationError = error;
  }
  const cleanupErrors: unknown[] = [];
  try {
    await nativeProbe?.settle();
  } catch (error) {
    cleanupErrors.push(error);
  }
  try {
    await page.evaluate(() => {
      const disarm = Reflect.get(globalThis, '__wmcOwnedCancellationDisarm') as
        | (() => void)
        | undefined;
      disarm?.();
    });
  } catch (error) {
    cleanupErrors.push(error);
  }
  try {
    await nativeProbe?.dispose();
  } catch (error) {
    cleanupErrors.push(error);
  }
  if (observationFailed) {
    if (cleanupErrors.length > 0)
      throw new AggregateError(
        [observationError, ...cleanupErrors],
        'GIF Stop observation and cleanup failed'
      );
    throw observationError;
  }
  if (cleanupErrors.length > 0)
    throw new AggregateError(cleanupErrors, 'GIF Stop probe cleanup failed');
  assert(observed);
  const { observedOutcome, trigger } = observed;
  const nativeProbeSnapshot = nativeProbe?.snapshot() ?? null;
  if (!trigger.clicked)
    return {
      id: setting.id,
      route: fallback ? 'main-thread-fallback' : 'worker',
      status: 'unverified' as const,
      reason: observedOutcome
        ? 'conversion-completed-before-active-stop'
        : 'no-eligible-active-stop-observation-before-timeout',
      trigger,
      nativeProbe: nativeProbeSnapshot,
    };
  assert.equal(trigger.completesBeforeClick, 0, 'Worker completed before Stop click');
  assert.equal(trigger.route, fallback ? 'main-thread-fallback' : 'worker');
  if (trigger.method === 'worker-progress') {
    assert.equal(fallback, false);
    assert(trigger.rawProgress);
    assert(['decoding', 'encoding'].includes(trigger.rawProgress.phase));
    assert(trigger.rawProgress.percent >= 74 && trigger.rawProgress.percent < 100);
    assert(trigger.rawProgress.currentFrame > 0);
    assert(trigger.rawProgress.encodedFrames === null || trigger.rawProgress.encodedFrames > 0);
  } else if (trigger.method === 'native-readback') {
    assert.equal(fallback && setting.id === 'small', true);
    assert.equal(trigger.progress, null, 'Native readback was reported as DOM progress');
    assert(trigger.qualifiedReadbacks >= 3 && trigger.priorCompletedFramesLowerBound >= 1);
    assert.equal(trigger.wasmResourceSeenAtClick, true);
    assert.equal(trigger.stopTaskScheduled && trigger.stopTaskRan, true);
  } else if (trigger.method === 'native-retained-init') {
    assert.equal(fallback, false);
    assert.equal(setting.id, 'small');
    assert.equal(trigger.progress, null, 'Native initialization was reported as DOM progress');
    assert(trigger.nativeRetainedInit);
    assert.equal(trigger.nativeRetainedInit.length, 160 * 90 * 4);
    assert.equal(trigger.nativeRetainedInit.status, 0);
    assert.equal(trigger.nativeRetainedInit.abi, 3);
    assert.equal(trigger.nativeRetainedInit.sourceAssetSha256, wasmAsset?.sha256);
    assert.equal(nativeProbeSnapshot?.status, 'clicked');
  } else {
    assert.equal(trigger.method, 'dom-progress');
    assert(trigger.progress !== null && trigger.progress >= 74 && trigger.progress < 100);
  }
  await page.waitForFunction(
    () => {
      const observed = Reflect.get(globalThis, '__wmcMotionObserver') as {
        idleAfterStopMs: number | null;
      };
      return observed.idleAfterStopMs !== null;
    },
    undefined,
    { timeout: CANCELLATION_TIMEOUT_MS }
  );
  const cancelled = await page.evaluate(() => {
    const observed = Reflect.get(globalThis, '__wmcMotionObserver') as {
      stopClickMs: number | null;
      idleAfterStopMs: number | null;
      gifPublicationCount: number;
      outputUrls: unknown[];
      workers: {
        starts: { options: Record<string, unknown> }[];
        completes: unknown[];
        terminationCalls: number;
      }[];
      workerConstructionFailures: { name: string }[];
    };
    return {
      stopClickMs: observed.stopClickMs,
      idleAfterStopMs: observed.idleAfterStopMs,
      gifPublicationCount: observed.gifPublicationCount,
      outputUrls: observed.outputUrls,
      workers: observed.workers,
      workerConstructionFailures: observed.workerConstructionFailures,
      timeOrigin: performance.timeOrigin,
    };
  });
  assert(cancelled.stopClickMs !== null && cancelled.idleAfterStopMs !== null);
  const stopToIdleMs = cancelled.idleAfterStopMs - cancelled.stopClickMs;
  assert(stopToIdleMs >= 0 && stopToIdleMs <= 500, 'Active Stop-to-idle exceeded 500 ms');
  assert(trigger.atMs !== null && cancelled.stopClickMs >= trigger.atMs);
  assert.equal(await page.locator('[data-testid="result-section"]').isVisible(), false);
  assert.equal(await page.locator('[data-testid="error-display"]').isVisible(), false);
  assert.equal(cancelled.gifPublicationCount, 0, 'Cancelled GIF published a Blob');
  assert.deepEqual(cancelled.outputUrls, [], 'Cancelled GIF retained an output URL');
  for (const [group, value] of [
    ['format', 'gif'],
    ['quality', setting.quality],
    ['scale', String(setting.scale)],
    ['smart-frame-skip', setting.smartFrameSkip],
  ]) {
    assert.equal(
      await page.locator(`[data-testid="option-${group}-${value}"] input`).isChecked(),
      true,
      `Cancelled conversion changed ${group}=${value}`
    );
  }
  if (fallback) {
    assert(wasmAsset, 'Owned GIF WASM asset is absent');
    assert.deepEqual(cancelled.workers, [], 'Fallback created a conversion Worker');
    assert.equal(cancelled.workerConstructionFailures.length, 1);
    assert.equal(cancelled.workerConstructionFailures[0]?.name, 'NotSupportedError');
  } else {
    const workers = cancelled.workers.filter((worker) =>
      worker.starts.some((start) => start.options.format === 'gif')
    );
    assert.equal(workers.length, 1, 'Cancelled GIF did not own one Worker');
    const options = workers[0]?.starts[0]?.options;
    assert.deepEqual(
      {
        format: options?.format,
        quality: options?.quality,
        scale: options?.scale,
        smartFrameSkip: options?.smartFrameSkip,
      },
      {
        format: 'gif',
        quality: setting.quality,
        scale: setting.scale,
        smartFrameSkip: setting.smartFrameSkip,
      }
    );
    assert.equal(workers[0]?.completes.length, 0, 'Cancelled Worker completed');
    assert.equal(workers[0]?.terminationCalls, 1, 'Cancelled Worker was not terminated once');
  }
  const recovery = fallback
    ? await measureFallback(page, setting.workload)
    : await measureMotion(page, setting.workload, 'warm', 0, wasmAsset);
  assertUsefulOutput(
    { workload: setting.workload.id, decoded: recovery.decoded },
    setting.workload
  );
  assert.equal(await page.evaluate(() => performance.timeOrigin), cancelled.timeOrigin);
  const after = await page.evaluate(() => {
    const observed = Reflect.get(globalThis, '__wmcMotionObserver') as {
      gifPublicationCount: number;
      workers: { completes: unknown[]; terminationCalls: number }[];
      workerConstructionFailures: unknown[];
    };
    return {
      gifPublicationCount: observed.gifPublicationCount,
      workers: observed.workers,
      workerConstructionFailures: observed.workerConstructionFailures,
    };
  });
  assert.equal(after.gifPublicationCount, 1, 'Recovery had stale or duplicate GIF publication');
  if (fallback) {
    assert.equal(after.workers.length, 0);
    assert.equal(after.workerConstructionFailures.length, 2);
  } else {
    assert.equal(
      after.workers[0]?.completes.length,
      0,
      'Cancelled Worker completed after recovery'
    );
    assert.equal(after.workers[0]?.terminationCalls, 1);
  }
  return {
    id: setting.id,
    route: fallback ? 'main-thread-fallback' : 'worker',
    status: 'passed' as const,
    inputSha256: setting.workload.inputSha256,
    settings: {
      quality: setting.quality,
      scale: setting.scale,
      smartFrameSkip: setting.smartFrameSkip,
    },
    trigger,
    nativeProbe: nativeProbeSnapshot,
    stopToIdleMs,
    cancelled,
    recovery,
  };
}

async function exerciseLargeTrim(
  browser: Browser,
  fixture: string,
  url: string,
  output: string,
  prefix: string,
  ranges: readonly LargeTrimRange[],
  selectForever = false
) {
  const context = await browser.newContext({
    locale: 'en-US',
    serviceWorkers: 'block',
    acceptDownloads: true,
  });
  const checks: Record<string, unknown>[] = [];
  const pageErrors: string[] = [];
  try {
    const page = await context.newPage();
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await loadApplication(page, url);
    const opened = performance.now();
    await selectFixture(page, fixture);
    const selectionMs = performance.now() - opened;
    await chooseOption(page, 'quality', 'low');
    await chooseOption(page, 'scale', '0.5');
    await chooseOption(page, 'smart-frame-skip', 'off');
    if (selectForever) await chooseOption(page, 'playback-count', 'forever');
    for (const format of ['webp', 'gif'] as const) {
      await chooseOption(page, 'format', format);
      const hashes: string[] = [];
      for (const range of ranges) {
        await selectLargeMp4Range(page, range);
        const convert = page.getByTestId('convert-button');
        const downloadButton = page.getByTestId('download-result-button');
        const previousHref = (await downloadButton.count())
          ? await downloadButton.getAttribute('href')
          : null;
        const begun = performance.now();
        await convert.click();
        await proceedIfPrompted(page);
        await page.waitForFunction(
          (previous) => {
            const href = document
              .querySelector('[data-testid="download-result-button"]')
              ?.getAttribute('href');
            const failure = document.querySelector('[data-testid="error-display"]');
            return Boolean(href && href !== previous) || Boolean(failure?.getClientRects().length);
          },
          previousHref,
          { timeout: CONVERSION_TIMEOUT_MS }
        );
        await waitForConversionOutcome(page, CONVERSION_TIMEOUT_MS);
        const conversionMs = performance.now() - begun;
        const downloadBegin = performance.now();
        const pending = page.waitForEvent('download', { timeout: 30_000 });
        await downloadButton.click();
        const download = await pending;
        assert.equal(await download.failure(), null);
        const downloadMs = performance.now() - downloadBegin;
        const file = `${prefix}-${range.id}.${format}`;
        const saved = join(output, file);
        await download.saveAs(saved);
        const decoded = await inspectLargeMp4Download(page, saved, format);
        hashes.push(decoded.sha256);
        checks.push({ range, format, file, conversionMs, downloadMs, ...decoded });
      }
      assert.equal(hashes[0], hashes[1], `${format} start and middle differ`);
      assert.notEqual(hashes[0], hashes[2], `${format} end must show a different GOP`);
    }
    await page.screenshot({ path: join(output, `${prefix}-trim.png`), fullPage: true });
    assert.deepEqual(pageErrors, []);
    return { selectionMs, checks };
  } finally {
    try {
      await writeFile(
        join(output, `${prefix}-trim.json`),
        JSON.stringify({ checks, pageErrors }, null, 2)
      );
    } finally {
      await context.close();
    }
  }
}

export async function run({
  browser,
  root,
  output,
}: {
  browser: Browser;
  root: string;
  output: string;
}) {
  assert(
    browser && typeof browser.newContext === 'function',
    'run.browser must be a launched Playwright Browser'
  );
  assert.equal(typeof root, 'string', 'run.root must be the bundle root path');
  assert.equal(typeof output, 'string', 'run.output must be the evidence directory path');

  const bundleRoot = await realpath(resolve(root));
  const largeContainerSelector = 'validation/windows/inputs/large-container-trim.json';
  let largeContainerSelectorText: string | undefined;
  try {
    largeContainerSelectorText = await readFile(
      resolve(bundleRoot, largeContainerSelector),
      'utf8'
    );
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  if (largeContainerSelectorText !== undefined) {
    assert.deepEqual(JSON.parse(largeContainerSelectorText), { scenario: 'large-container-trim' });
    const selectors = await readdir(resolve(bundleRoot, dirname(largeContainerSelector)));
    assert.deepEqual(
      selectors.filter((name) => name.endsWith('.json')),
      [basename(largeContainerSelector)]
    );
    const build = await readBuild(bundleRoot, 'dist', validateBundleFile, {
      verifyInventory: true,
      exactInventory: true,
    });
    const started = await startStaticServer(bundleRoot);
    try {
      await mkdir(output, { recursive: true });
      const fixtures = [];
      for (const specimen of LARGE_CONTAINER_RECIPES) {
        const recipe = await validateBundleFile(bundleRoot, specimen.path);
        fixtures.push(
          await withLargeContainer(recipe, specimen, bundleRoot, (fixture) =>
            exerciseLargeTrim(
              browser,
              fixture,
              started.url,
              output,
              `large-${specimen.name}`,
              largeContainerRanges(specimen.duration),
              true
            )
          )
        );
      }
      return { profile: 'large-container-trim', status: 'passed', build, fixtures };
    } finally {
      await closeServer(started.server);
    }
  }
  const largeMp4Selector = 'validation/windows/inputs/large-mp4-trim.json';
  let largeMp4SelectorText: string | undefined;
  try {
    largeMp4SelectorText = await readFile(resolve(bundleRoot, largeMp4Selector), 'utf8');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  if (largeMp4SelectorText !== undefined) {
    assert.deepEqual(JSON.parse(largeMp4SelectorText), { scenario: 'large-mp4-trim' });
    const selectors = await readdir(resolve(bundleRoot, dirname(largeMp4Selector)));
    assert.deepEqual(
      selectors.filter((name) => name.endsWith('.json')),
      [basename(largeMp4Selector)]
    );
    const recipe = await validateBundleFile(bundleRoot, LARGE_MP4_RECIPE);
    const build = await readBuild(bundleRoot, 'dist', validateBundleFile, {
      verifyInventory: true,
      exactInventory: true,
    });
    const started = await startStaticServer(bundleRoot);
    try {
      await mkdir(output, { recursive: true });
      const inspected = await withLargeMp4(recipe, bundleRoot, (fixture) =>
        exerciseLargeTrim(browser, fixture, started.url, output, 'large-mp4', LARGE_MP4_RANGES)
      );
      return { profile: 'large-mp4-trim', status: 'passed', build, ...inspected };
    } finally {
      await closeServer(started.server);
    }
  }
  const handoffConfigPath = 'validation/windows/inputs/service-worker-handoff.json';
  const handoffSelector = basename(handoffConfigPath);
  let handoffConfig: unknown;
  try {
    if ((await stat(resolve(bundleRoot, handoffConfigPath))).isFile()) {
      const configPath = await validateBundleFile(bundleRoot, handoffConfigPath);
      handoffConfig = JSON.parse(await readFile(configPath, 'utf8'));
    }
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  if (isRecord(handoffConfig) && handoffConfig.mode === 'm5-legacy-removal') {
    const competingSelectors = (
      await readdir(resolve(bundleRoot, dirname(handoffConfigPath)))
    ).filter((name) => name.endsWith('.json') && name !== handoffSelector);
    assert.deepEqual(competingSelectors, [], 'Owned-only removal requires an exclusive selector');
  }
  const pixelScenario = 'owned-vp8-product-v8-low-inputs';
  const pixelSelector = resolve(
    bundleRoot,
    'validation/windows/inputs/owned-vp8-product-v8-low-inputs.json'
  );
  let pixelSelectorText: string | undefined;
  try {
    pixelSelectorText = await readFile(pixelSelector, 'utf8');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  if (pixelSelectorText !== undefined) {
    assert.deepEqual(JSON.parse(pixelSelectorText), { scenario: pixelScenario });
    const selected = await readdir(resolve(bundleRoot, 'validation/windows/inputs'));
    assert.deepEqual(
      selected.filter((name) => name.endsWith('.json') && name !== `${pixelScenario}.json`),
      []
    );
    const [prior, candidate] = await Promise.all([
      readBuild(bundleRoot, 'validation/windows/prior-dist', validateBundleFile, {
        verifyInventory: true,
        exactInventory: true,
      }),
      readBuild(bundleRoot, 'dist', validateBundleFile, {
        verifyInventory: true,
        exactInventory: true,
      }),
    ]);
    const started = await startStaticServer(bundleRoot);
    try {
      return await exerciseOwnedVp8V8PixelInputs({
        browser,
        bundleRoot,
        output,
        prior,
        candidate,
        server: started,
        validateBundleFile,
        loadApplication,
      });
    } finally {
      await closeServer(started.server);
    }
  }
  const vp8ProductSelectors = [
    {
      scenario: 'owned-vp8-product',
      selectorPath: 'validation/windows/inputs/owned-vp8-product.json',
    },
    {
      scenario: 'owned-vp8-product-ba',
      selectorPath: 'validation/windows/inputs/owned-vp8-product-ba.json',
    },
    {
      scenario: 'owned-vp8-product-near-cap',
      selectorPath: 'validation/windows/inputs/owned-vp8-product-near-cap.json',
    },
    {
      scenario: 'owned-vp8-product-large-admitted',
      selectorPath: 'validation/windows/inputs/owned-vp8-product-large-admitted.json',
    },
    {
      scenario: 'owned-vp8-product-v8-low',
      selectorPath: 'validation/windows/inputs/owned-vp8-product-v8-low.json',
    },
    {
      scenario: 'owned-vp8-product-v8-low-ba',
      selectorPath: 'validation/windows/inputs/owned-vp8-product-v8-low-ba.json',
    },
    {
      scenario: 'owned-vp8-product-v8-medium',
      selectorPath: 'validation/windows/inputs/owned-vp8-product-v8-medium.json',
    },
    {
      scenario: 'owned-vp8-product-v8-medium-ba',
      selectorPath: 'validation/windows/inputs/owned-vp8-product-v8-medium-ba.json',
    },
    {
      scenario: 'owned-vp8-product-v8-high',
      selectorPath: 'validation/windows/inputs/owned-vp8-product-v8-high.json',
    },
    {
      scenario: 'owned-vp8-product-v8-high-ba',
      selectorPath: 'validation/windows/inputs/owned-vp8-product-v8-high-ba.json',
    },
  ] as const;
  for (const { scenario, selectorPath } of vp8ProductSelectors) {
    let selectorText: string;
    try {
      selectorText = await readFile(resolve(bundleRoot, selectorPath), 'utf8');
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') continue;
      throw error;
    }
    assert.deepEqual(JSON.parse(selectorText), { scenario });
    const selected = await readdir(resolve(bundleRoot, 'validation/windows/inputs'));
    assert.deepEqual(
      selected.filter((name) => name.endsWith('.json') && name !== `${scenario}.json`),
      []
    );
    const [prior, candidate] = await Promise.all([
      readBuild(bundleRoot, 'validation/windows/prior-dist', validateBundleFile, {
        verifyInventory: true,
        exactInventory: true,
      }),
      readBuild(bundleRoot, 'dist', validateBundleFile, {
        verifyInventory: true,
        exactInventory: true,
      }),
    ]);
    const started = await startStaticServer(bundleRoot);
    try {
      const exercise = () =>
        exerciseOwnedVp8Product({
          browser,
          bundleRoot,
          output,
          scenario,
          prior,
          candidate,
          server: started,
          validateBundleFile,
          loadApplication,
        });
      return scenario.includes('-v8')
        ? await withVp8WindowsEnvironment(browser, output, scenario, exercise)
        : await exercise();
    } finally {
      await closeServer(started.server);
    }
  }
  const ownerRetentionSelector = resolve(
    bundleRoot,
    'validation/windows/inputs/owned-vp8-owner-retention.json'
  );
  let ownerRetentionSelectorText: string | undefined;
  try {
    ownerRetentionSelectorText = await readFile(ownerRetentionSelector, 'utf8');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  if (ownerRetentionSelectorText !== undefined) {
    assert.deepEqual(JSON.parse(ownerRetentionSelectorText), {
      scenario: 'owned-vp8-owner-retention',
    });
    const selected = await readdir(resolve(bundleRoot, 'validation/windows/inputs'));
    assert.deepEqual(
      selected.filter(
        (name) => name.endsWith('.json') && name !== 'owned-vp8-owner-retention.json'
      ),
      []
    );
    const candidate = await readBuild(bundleRoot, 'dist', validateBundleFile, {
      verifyInventory: true,
      exactInventory: true,
    });
    const started = await startStaticServer(bundleRoot);
    try {
      return await exerciseOwnedVp8OwnerRetention({
        browser,
        bundleRoot,
        output,
        candidate,
        server: started,
        validateBundleFile,
        loadApplication,
      });
    } finally {
      await closeServer(started.server);
    }
  }
  const demuxMeasurementSelector = resolve(
    bundleRoot,
    'validation/windows/inputs/owned-demux-service-measurement.json'
  );
  let demuxMeasurementSelectorText: string | undefined;
  try {
    demuxMeasurementSelectorText = await readFile(demuxMeasurementSelector, 'utf8');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  if (demuxMeasurementSelectorText !== undefined) {
    assert.deepEqual(JSON.parse(demuxMeasurementSelectorText), {
      scenario: 'owned-demux-service-measurement',
    });
    const selected = await readdir(resolve(bundleRoot, 'validation/windows/inputs'));
    assert.deepEqual(
      selected.filter(
        (name) => name.endsWith('.json') && name !== 'owned-demux-service-measurement.json'
      ),
      [],
      'Demux service measurement requires one focused selector'
    );
    const build = await readBuild(bundleRoot, 'dist', validateBundleFile, {
      verifyInventory: true,
      exactInventory: true,
    });
    const ownedWasm = build.state.files.filter((file) =>
      /^assets\/owned-demux[-.][\w-]{8}\.wasm$/.test(file.path)
    );
    assert(ownedWasm.length <= 1, 'Ambiguous production demux WASM assets');
    const ownerManifest = JSON.parse(
      await readFile(
        await validateBundleFile(
          bundleRoot,
          'validation/windows/gif-quantization-owner-video.json'
        ),
        'utf8'
      )
    ) as {
      schemaVersion: number;
      input: { path: string; bytes: number; sha256: string };
      smallControl: { path: string; bytes: number; sha256: string };
    };
    assert.equal(ownerManifest.schemaVersion, 1);
    assert.deepEqual(ownerManifest.input, {
      path: 'validation/windows/private-inputs/motion-owner-video.mp4',
      bytes: 1_092_710,
      sha256: 'c1ebdf56c8af5d830c6b86689d2bff05cbc3f371da3b1c898c4cfad8a335373c',
      width: 720,
      height: 720,
      decodedSourceFrames: 671,
      videoDurationUs: 11_157_178,
    });
    assert.equal(ownerManifest.smallControl.path, MOTION_SMALL_FIXTURE);
    assert.equal(ownerManifest.smallControl.bytes, 5_184);
    assert.equal(
      ownerManifest.smallControl.sha256,
      'de4c15ff513d41c964eadb5d45ce08030b2a94eea501e9f86edfd8a301e1411e'
    );
    return exerciseOwnedDemuxServiceMeasurement({
      browser,
      bundleRoot,
      output,
      build,
      validateBundleFile,
      expectedEngine: ownedWasm.length ? 'owned-rust-wasm' : 'mediabunny',
      inputs: [
        {
          id: 'owner',
          path: ownerManifest.input.path,
          size: ownerManifest.input.bytes,
          sha256: ownerManifest.input.sha256,
          trimStart: 1.25,
        },
        {
          id: 'small',
          path: ownerManifest.smallControl.path,
          size: ownerManifest.smallControl.bytes,
          sha256: ownerManifest.smallControl.sha256,
          trimStart: 0.5,
        },
      ],
    });
  }
  const demuxSelector = resolve(bundleRoot, 'validation/windows/inputs/owned-demux-product.json');
  let demuxSelectorText: string | undefined;
  try {
    demuxSelectorText = await readFile(demuxSelector, 'utf8');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  if (demuxSelectorText !== undefined) {
    assert.deepEqual(JSON.parse(demuxSelectorText), { scenario: 'owned-demux-product' });
    const selected = await readdir(resolve(bundleRoot, 'validation/windows/inputs'));
    assert.deepEqual(
      selected.filter((name) => name.endsWith('.json') && name !== 'owned-demux-product.json'),
      []
    );
    const build = await readBuild(bundleRoot, 'dist', validateBundleFile, {
      verifyInventory: true,
      exactInventory: true,
    });
    const started = await startStaticServer(bundleRoot);
    try {
      return await exerciseOwnedDemuxProduct({
        browser,
        bundleRoot,
        output,
        build,
        url: started.url,
        validateBundleFile,
        loadApplication,
      });
    } finally {
      await closeServer(started.server);
    }
  }
  const vp8Selector = resolve(bundleRoot, 'validation/windows/inputs/owned-vp8-native.json');
  let vp8SelectorText: string | undefined;
  try {
    vp8SelectorText = await readFile(vp8Selector, 'utf8');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  if (vp8SelectorText !== undefined) {
    assert.deepEqual(JSON.parse(vp8SelectorText), { scenario: 'owned-vp8-native' });
    const selected = await readdir(resolve(bundleRoot, 'validation/windows/inputs'));
    assert.deepEqual(
      selected.filter((name) => name.endsWith('.json') && name !== 'owned-vp8-native.json'),
      []
    );
    const build = await readBuild(bundleRoot, 'dist', validateBundleFile, {
      verifyInventory: true,
      exactInventory: true,
    });
    const started = await startStaticServer(bundleRoot);
    let context: BrowserContext | undefined;
    const checks = [];
    const errors: string[] = [];
    const observation: Record<string, unknown> = {
      scenario: 'owned-vp8-native',
      status: 'running',
      browserVersion: browser.version(),
      build,
      qualification:
        'actual raw VP8 encode/decode probe; preset calibration and fallback removal remain unqualified',
    };
    try {
      await mkdir(output, { recursive: true });
      context = await browser.newContext({ locale: 'en-US' });
      const page = await context.newPage();
      page.on('pageerror', (error) => errors.push(error.message));
      await loadApplication(page, started.url);
      for (const [width, height] of [
        [64, 48],
        [17, 13],
      ] as const) {
        const rgba = Array.from({ length: width * height * 4 }, (_, i) => {
          const pixel = Math.floor(i / 4),
            x = pixel % width,
            y = Math.floor(pixel / width);
          return i % 4 === 3
            ? 255
            : i % 4 === 0
              ? Math.round((x * 255) / Math.max(1, width - 1))
              : i % 4 === 1
                ? Math.round((y * 255) / Math.max(1, height - 1))
                : ((x + y) % 2) * 255;
        });
        for (const bitrate of [200_000, 800_000, 2_000_000]) {
          const result = await page.evaluate(runOwnedVp8NativeProbe, {
            rgba,
            width,
            height,
            bitrate,
          });
          if (result.status === 'encoded') {
            const frame = Buffer.from(result.rawFrame);
            const prefix = Buffer.alloc(20);
            prefix.write('RIFF', 0);
            prefix.writeUInt32LE(12 + frame.length + (frame.length & 1), 4);
            prefix.write('WEBPVP8 ', 8);
            prefix.writeUInt32LE(frame.length, 16);
            const file = `native-vp8-${width}x${height}-${bitrate}.webp`;
            const webp = Buffer.concat([prefix, frame, Buffer.alloc(frame.length & 1)]);
            await writeFile(join(output, file), webp);
            const { rawFrame: _rawFrame, ...metadata } = result;
            checks.push({
              width,
              height,
              bitrate,
              inputSha256: sha256(Buffer.from(rgba)),
              ...metadata,
              file,
              bytes: webp.length,
              sha256: sha256(webp),
            });
          } else {
            checks.push({ width, height, bitrate, ...result });
          }
        }
      }
      await page.screenshot({ path: join(output, 'owned-vp8-native.png'), fullPage: true });
      assert.deepEqual(errors, []);
      observation.checks = checks;
      observation.status = 'passed';
      return { profile: 'owned-vp8-native', status: 'passed', checks };
    } catch (error) {
      observation.status = 'failed';
      observation.error = describeMediaFailure(error);
      throw error;
    } finally {
      const cleanupErrors: unknown[] = [];
      try {
        await context?.close();
      } catch (error) {
        cleanupErrors.push(error);
      }
      try {
        await closeServer(started.server);
      } catch (error) {
        cleanupErrors.push(error);
      }
      observation.errors = errors;
      observation.cleanupErrors = cleanupErrors.map(describeMediaFailure);
      if (cleanupErrors.length) observation.status = 'failed';
      await writeFile(
        join(output, 'owned-vp8-native.json'),
        `${JSON.stringify(observation, null, 2)}\n`
      );
      if (cleanupErrors.length)
        throw new AggregateError(cleanupErrors, 'Native VP8 probe cleanup failed');
    }
  }
  const motionSelectors = [
    {
      scenario: 'gif-owned-cancellation-matrix',
      path: 'validation/windows/inputs/gif-owned-cancellation-matrix.json',
    },
    {
      scenario: 'gif-quantization-default',
      path: 'validation/windows/inputs/gif-quantization-default.json',
    },
    {
      scenario: 'gif-quantization-primary',
      path: 'validation/windows/inputs/gif-quantization-primary.json',
    },
    {
      scenario: 'gif-quantization-secondary',
      path: 'validation/windows/inputs/gif-quantization-secondary.json',
    },
    {
      scenario: 'gif-quantization-small',
      path: 'validation/windows/inputs/gif-quantization-small.json',
    },
    {
      scenario: 'gif-owned-fallback-recovery',
      path: 'validation/windows/inputs/gif-owned-fallback-recovery.json',
    },
    {
      scenario: 'motion-signature-owner-recovery',
      path: 'validation/windows/inputs/motion-signature-owner-recovery.json',
    },
    {
      scenario: 'motion-signature-owner-video',
      path: 'validation/windows/inputs/motion-signature-owner-video.json',
    },
    {
      scenario: MOTION_SIGNATURE_SCENARIO,
      path: 'validation/windows/inputs/motion-signature.json',
    },
    {
      scenario: MOTION_SIGNATURE_RECOVERY_SCENARIO,
      path: 'validation/windows/inputs/motion-signature-recovery.json',
    },
  ] as const;
  const motionPresent = await Promise.all(
    motionSelectors.map(async ({ path }) => {
      try {
        return (await stat(resolve(bundleRoot, path))).isFile();
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
        throw error;
      }
    })
  );
  assert(motionPresent.filter(Boolean).length <= 1, 'Conflicting motion signature selectors');
  const motionIndex = motionPresent.findIndex(Boolean);
  if (motionIndex >= 0) {
    const { scenario, path: selectorPath } = motionSelectors[motionIndex]!;
    const selected: unknown = JSON.parse(
      await readFile(await validateBundleFile(bundleRoot, selectorPath), 'utf8')
    );
    assert.deepEqual(selected, { scenario });
    const presentSelectors = await readdir(resolve(bundleRoot, 'validation/windows/inputs'));
    assert.deepEqual(
      [
        'analysis-worker-recovery.json',
        'app-update.json',
        'conversion-option-contract.json',
        'gif-quantization-default.json',
        'gif-quantization-primary.json',
        'gif-quantization-secondary.json',
        'gif-quantization-small.json',
        'gif-owned-cancellation-matrix.json',
        'gif-owned-fallback-recovery.json',
        'motion-signature-owner-recovery.json',
        'motion-signature-owner-video.json',
        'motion-signature.json',
        'motion-signature-recovery.json',
        'narrow-output.json',
        'native-ui.json',
        'output-finalization-v2.json',
        'output-finalization.json',
        'packet-lookup.json',
        'preview-retry.json',
        'recovery.json',
        'selection-preview.json',
        'service-worker-handoff.json',
        'settings-schema.json',
        'trim-submission.json',
        'webp-initialization.json',
      ].filter((name) => name !== `${scenario}.json` && presentSelectors.includes(name)),
      [],
      'GIF measurement requires one focused selector'
    );
    const cancellationMatrix = scenario === 'gif-owned-cancellation-matrix';
    const quantizationScenario = scenario.startsWith('gif-quantization-') || cancellationMatrix;
    const ownerVideo =
      quantizationScenario ||
      scenario === 'motion-signature-owner-video' ||
      scenario === 'motion-signature-owner-recovery' ||
      scenario === 'gif-owned-fallback-recovery';
    const [smallPath, primaryPath, build, headersPath] = await Promise.all([
      validateBundleFile(bundleRoot, MOTION_SMALL_FIXTURE),
      validateBundleFile(
        bundleRoot,
        ownerVideo
          ? 'validation/windows/private-inputs/motion-owner-video.mp4'
          : MOTION_PRIMARY_FIXTURE
      ),
      readBuild(bundleRoot, 'dist', validateBundleFile, {
        verifyInventory: true,
        exactInventory: true,
      }),
      validateBundleFile(bundleRoot, 'dist/_headers'),
    ]);
    const headerRules = parseHeaderRules(await readFile(headersPath, 'utf8'));
    const gifWasmFiles = build.state.files.filter((file) =>
      /^assets\/gif-scalar-quantizer[-.][\w-]{8}\.wasm$/.test(file.path)
    );
    assert(gifWasmFiles.length <= 1, 'Build contains multiple scalar GIF WASM assets');
    const wasmAsset: MotionWasmAsset | null = gifWasmFiles[0]
      ? {
          path: `/${gifWasmFiles[0].path}`,
          sha256: gifWasmFiles[0].sha256,
          size: gifWasmFiles[0].size,
        }
      : null;
    const demuxWasmFiles = build.state.files.filter((file) =>
      /^assets\/owned-demux[-.][\w-]{8}\.wasm$/.test(file.path)
    );
    assert(demuxWasmFiles.length <= 1, 'Build contains multiple owned demux WASM assets');
    const additionalWasmAssets: MotionWasmAsset[] = demuxWasmFiles.map((file) => ({
      path: `/${file.path}`,
      sha256: file.sha256,
      size: file.size,
    }));
    const smallSha256 = sha256(await readFile(smallPath));
    const primarySha256 = sha256(await readFile(primaryPath));
    const ownerManifest = ownerVideo
      ? (JSON.parse(
          await readFile(
            await validateBundleFile(
              bundleRoot,
              quantizationScenario
                ? 'validation/windows/gif-quantization-owner-video.json'
                : 'validation/windows/motion-owner-video.json'
            ),
            'utf8'
          )
        ) as {
          experiment?: string;
          input: { bytes: number; sha256: string; videoDurationUs: number };
          settings: {
            quality: 'medium';
            scale: number;
            smartFrameSkip?: 'off';
            secondarySmartFrameSkip?: 'low';
          };
          oracle: {
            width: number;
            height: number;
            durationToleranceUs: number;
            maxDecodedOutputFrames?: number;
            maxSavedBytes?: number;
            loopCount?: number;
          };
          smallControl?: {
            bytes: number;
            sha256: string;
            quality: 'low';
            scale: number;
            smartFrameSkip: 'low';
          };
          defaultQualification?: {
            quality: 'medium';
            scale: number;
            smartFrameSkip: 'off';
            width: number;
            height: number;
          };
        })
      : null;
    if (ownerManifest) {
      assert.equal(
        primarySha256,
        ownerManifest.input.sha256,
        'Guest input digest differs from frozen owner manifest'
      );
      assert.equal(
        (await stat(primaryPath)).size,
        ownerManifest.input.bytes,
        'Guest input size differs from frozen owner manifest'
      );
      if (quantizationScenario) {
        assert.equal(ownerManifest.experiment, 'gif-quantization-490');
        assert.equal(smallSha256, ownerManifest.smallControl?.sha256);
        assert.equal((await stat(smallPath)).size, ownerManifest.smallControl?.bytes);
        assert.deepEqual(
          {
            quality: ownerManifest.settings.quality,
            scale: ownerManifest.settings.scale,
            primarySkip: ownerManifest.settings.smartFrameSkip,
            secondarySkip: ownerManifest.settings.secondarySmartFrameSkip,
          },
          { quality: 'medium', scale: 1, primarySkip: 'off', secondarySkip: 'low' }
        );
        assert.deepEqual(
          ownerManifest.smallControl && {
            quality: ownerManifest.smallControl.quality,
            scale: ownerManifest.smallControl.scale,
            skip: ownerManifest.smallControl.smartFrameSkip,
          },
          { quality: 'low', scale: 1, skip: 'low' }
        );
        assert.deepEqual(
          {
            frames: ownerManifest.oracle.maxDecodedOutputFrames,
            bytes: ownerManifest.oracle.maxSavedBytes,
            loop: ownerManifest.oracle.loopCount,
          },
          { frames: 400, bytes: 100_663_296, loop: 0 }
        );
      }
    }
    const defaultQualification =
      scenario === 'gif-quantization-default' ? ownerManifest?.defaultQualification : undefined;
    if (scenario === 'gif-quantization-default') {
      assert(defaultQualification, 'Default qualification settings missing');
      assert.deepEqual(defaultQualification, {
        quality: 'medium',
        scale: 0.75,
        smartFrameSkip: 'off',
        width: 540,
        height: 540,
      });
    }
    const ownerSettings = ownerManifest
      ? {
          quality: ownerManifest.settings.quality,
          scale: defaultQualification?.scale ?? ownerManifest.settings.scale,
          width: defaultQualification?.width ?? ownerManifest.oracle.width,
          height: defaultQualification?.height ?? ownerManifest.oracle.height,
          expectedDurationUs: ownerManifest.input.videoDurationUs,
          durationToleranceUs: ownerManifest.oracle.durationToleranceUs,
          oracleKind: 'owner-video' as const,
        }
      : {};
    const workloads = [
      {
        id: 'primary-enabled',
        fixture: primaryPath,
        inputSha256: primarySha256,
        width: 320,
        height: 180,
        smartFrameSkip: 'low',
        ...ownerSettings,
      },
      {
        id: 'small-enabled',
        fixture: smallPath,
        inputSha256: smallSha256,
        width: 160,
        height: 90,
        smartFrameSkip: 'low',
      },
      {
        id: 'primary-off',
        fixture: primaryPath,
        inputSha256: primarySha256,
        width: 320,
        height: 180,
        smartFrameSkip: 'off',
        ...ownerSettings,
      },
    ] as const;
    const started = await startStaticServer(bundleRoot);
    const assetRequests = () => ({
      paths: [...started.observedAssetRequests],
      overflow: started.observedAssetOverflow,
    });
    const wasmAssetRequests = () => ({
      paths: [...started.observedWasmAssetRequests],
      overflow: started.observedWasmAssetOverflow,
    });
    let firstSample: {
      sample: Awaited<ReturnType<typeof measureMotion>>;
      wasmRequests: ReturnType<typeof wasmAssetRequests>;
    } | null = null;
    const attachDeliveryEvidence = (sample: Awaited<ReturnType<typeof measureMotion>>) => {
      const workerPath = new URL(sample.worker.url).pathname;
      const wasmRequests = wasmAssetRequests();
      const wasmWarmCache =
        sample.condition === 'warm' && firstSample?.sample.workload === sample.workload
          ? classifyWasmWarmCache({
              asset: wasmAsset,
              first: firstSample.sample.cacheObservation.wasmAssetCache,
              warm: sample.cacheObservation.wasmAssetCache,
              firstHost: firstSample.wasmRequests,
              warmHost: wasmRequests,
              firstController: firstSample.sample.cacheObservation.serviceWorkerController,
              warmController: sample.cacheObservation.serviceWorkerController,
            })
          : null;
      const additionalWasmWarmCaches = additionalWasmAssets.map((asset) => {
        if (sample.condition !== 'warm' || firstSample?.sample.workload !== sample.workload)
          return { path: asset.path, evidence: null };
        const first = firstSample.sample.cacheObservation.additionalWasmAssetCaches.find(
          (entry) => entry.path === asset.path
        );
        const warm = sample.cacheObservation.additionalWasmAssetCaches.find(
          (entry) => entry.path === asset.path
        );
        assert(first && warm, 'Additional WASM cache observations missing');
        return {
          path: asset.path,
          evidence: classifyWasmWarmCache({
            asset,
            first,
            warm,
            firstHost: firstSample.wasmRequests,
            warmHost: wasmRequests,
            firstController: firstSample.sample.cacheObservation.serviceWorkerController,
            warmController: sample.cacheObservation.serviceWorkerController,
          }),
        };
      });
      if (sample.condition !== 'warm') firstSample = { sample, wasmRequests };
      return Object.assign(sample, {
        deliveryEvidence: {
          staticServerJsAssetRequests: assetRequests(),
          staticServerWasmAssetRequests: wasmRequests,
          wasmWarmCache,
          additionalWasmWarmCaches,
          workerCacheControlFromDistHeaders:
            matchedHeaders(headerRules, workerPath).get('cache-control') ?? null,
          workerCacheHeaderSource: 'dist/_headers',
        },
      });
    };
    const evidencePath = join(output, `${scenario}.json`);
    const samples: unknown[] = [];
    const diagnostics: MotionDiagnostic[] = [];
    let result: Record<string, unknown> = {
      scenario,
      status: 'started',
      build,
      fixtureSha256: { small: smallSha256, primary: primarySha256 },
      inputManifest: ownerManifest,
      gifWasmAsset: wasmAsset,
      additionalWasmAssets,
      staticServerJsAssetRequests: assetRequests(),
      staticServerWasmAssetRequests: wasmAssetRequests(),
      samples,
      diagnostics,
    };
    if (cancellationMatrix) {
      let context: BrowserContext | undefined;
      let failure: unknown;
      let failed = false;
      const cases: unknown[] = [];
      const caseFailures: unknown[] = [];
      const caseErrors: { id: string; route: string; stage: string; error: string }[] = [];
      const network: MediaNetworkDiagnostics = {
        pageErrors: [],
        consoleErrors: [],
        failedRequests: [],
        failedResponses: [],
      };
      const expectedBlobAborts: { resourceType: string; protocol: 'blob:' }[] = [];
      result = { ...result, cases, caseErrors, network, expectedBlobAborts };
      try {
        assert(ownerManifest, 'Frozen owner input manifest is absent');
        assert(wasmAsset, 'Built owned GIF WASM asset is absent');
        const defaultSetting = ownerManifest.defaultQualification;
        assert(defaultSetting, 'Frozen owner default settings are absent');
        assert.deepEqual(defaultSetting, {
          quality: 'medium',
          scale: 0.75,
          smartFrameSkip: 'off',
          width: 540,
          height: 540,
        });
        const settings: OwnedCancellationSetting[] = [
          {
            id: 'primary',
            workload: { ...workloads[2]!, quality: 'medium', scale: 1 },
            quality: 'medium',
            scale: 1,
            smartFrameSkip: 'off',
          },
          {
            id: 'default',
            workload: {
              ...workloads[2]!,
              quality: 'medium',
              scale: 0.75,
              width: defaultSetting.width,
              height: defaultSetting.height,
            },
            quality: 'medium',
            scale: 0.75,
            smartFrameSkip: 'off',
          },
          {
            id: 'small',
            workload: { ...workloads[1]!, quality: 'low', scale: 1 },
            quality: 'low',
            scale: 1,
            smartFrameSkip: 'low',
          },
        ];
        context = await browser.newContext({ acceptDownloads: true, locale: 'en-US' });
        await mkdir(output, { recursive: true });
        for (const fallback of [false, true]) {
          for (const setting of settings) {
            result.activeCase = {
              id: setting.id,
              route: fallback ? 'main-thread-fallback' : 'worker',
            };
            const page = await context.newPage();
            page.on('pageerror', (error) => network.pageErrors.push(error.message.slice(0, 400)));
            page.on('console', (message) => {
              if (message.type() === 'error')
                network.consoleErrors.push(message.text().slice(0, 400));
            });
            page.on('requestfailed', (request) => {
              const failedUrl = new URL(request.url());
              const error = request.failure()?.errorText ?? 'unknown';
              if (failedUrl.protocol === 'blob:' && error === 'net::ERR_ABORTED') {
                if (expectedBlobAborts.length < 128)
                  expectedBlobAborts.push({
                    resourceType: request.resourceType(),
                    protocol: 'blob:',
                  });
                else network.failedRequests.push({ url: 'blob-overflow', error });
                return;
              }
              network.failedRequests.push({
                url: failedUrl.pathname.slice(0, 160),
                error: error.slice(0, 200),
              });
            });
            page.on('response', (response) => {
              if (response.status() >= 400)
                network.failedResponses.push({
                  status: response.status(),
                  url: new URL(response.url()).pathname.slice(0, 160),
                });
            });
            let caseRecorded = false;
            try {
              await page.addInitScript(installMotionObserver, {
                forceConversionWorkerFailure: fallback,
              });
              const one = await exerciseOwnedCancellationCase(
                page,
                started.url,
                setting,
                fallback,
                wasmAsset
              );
              cases.push(one);
              caseRecorded = true;
              assert.equal(
                one.status,
                'passed',
                `Active cancellation ${setting.id}/${one.route} was unverified: ${one.status === 'unverified' ? one.reason : 'unknown'}`
              );
            } catch (error) {
              caseFailures.push(error);
              caseErrors.push({
                id: setting.id,
                route: fallback ? 'main-thread-fallback' : 'worker',
                stage: 'active-cancellation',
                error: describeMediaFailure(error),
              });
              if (!caseRecorded) {
                const observation = await page
                  .evaluate(() => {
                    const motion = Reflect.get(globalThis, '__wmcMotionObserver') as
                      | {
                          stopClickMs: number | null;
                          idleAfterStopMs: number | null;
                          gifPublicationCount: number;
                          workers: unknown[];
                          workerConstructionFailures: unknown[];
                        }
                      | undefined;
                    return {
                      trigger: Reflect.get(globalThis, '__wmcOwnedCancellation') ?? null,
                      motion: motion
                        ? {
                            stopClickMs: motion.stopClickMs,
                            idleAfterStopMs: motion.idleAfterStopMs,
                            gifPublicationCount: motion.gifPublicationCount,
                            workers: motion.workers,
                            workerConstructionFailures: motion.workerConstructionFailures,
                          }
                        : null,
                    };
                  })
                  .catch(() => null);
                cases.push({
                  id: setting.id,
                  route: fallback ? 'main-thread-fallback' : 'worker',
                  status: 'failed',
                  error: describeMediaFailure(error),
                  observation,
                });
              }
            } finally {
              try {
                await page.close();
              } catch (closeError) {
                caseFailures.push(closeError);
                caseErrors.push({
                  id: setting.id,
                  route: fallback ? 'main-thread-fallback' : 'worker',
                  stage: 'page-close',
                  error: describeMediaFailure(closeError),
                });
              }
            }
            await writeFile(
              evidencePath,
              `${JSON.stringify({ ...result, status: 'running', activeCase: null }, null, 2)}\n`
            );
          }
        }
        result.activeCase = null;
        try {
          await assertMediaNetworkDiagnostics(output, network);
        } catch (error) {
          caseFailures.push(error);
          caseErrors.push({
            id: 'matrix',
            route: 'all',
            stage: 'network-diagnostics',
            error: describeMediaFailure(error),
          });
        }
        if (caseFailures.length)
          throw new AggregateError(
            caseFailures,
            'Active cancellation matrix has failed or unverified cases'
          );
        result = { ...result, browserVersion: browser.version(), status: 'passed' };
        return { profile: scenario, ...result };
      } catch (error) {
        result = { ...result, status: 'failed', error: describeMediaFailure(error) };
        if (error instanceof AggregateError)
          result.errorDetails = error.errors.map((entry) => describeMediaFailure(entry));
        failure = error;
        failed = true;
      } finally {
        await finishMotionProfile({
          context,
          server: started.server,
          output,
          evidencePath,
          result,
          assetRequests,
          wasmAssetRequests,
          failed,
          failure,
        });
      }
    }
    if (
      scenario === MOTION_SIGNATURE_RECOVERY_SCENARIO ||
      scenario === 'motion-signature-owner-recovery' ||
      scenario === 'gif-owned-fallback-recovery'
    ) {
      let context: BrowserContext | undefined;
      let failure: unknown;
      let failed = false;
      const artifacts: Artifact[] = [];
      const network: MediaNetworkDiagnostics = {
        pageErrors: [],
        consoleErrors: [],
        failedRequests: [],
        failedResponses: [],
      };
      const expectedBlobAborts: { resourceType: string; protocol: 'blob:' }[] = [];
      result = { ...result, network, expectedBlobAborts, artifacts };
      try {
        context = await browser.newContext({ acceptDownloads: true, locale: 'en-US' });
        const page = await context.newPage();
        page.on('pageerror', (error) => network.pageErrors.push(error.message.slice(0, 400)));
        page.on('console', (message) => {
          if (message.type() === 'error') network.consoleErrors.push(message.text().slice(0, 400));
        });
        page.on('requestfailed', (request) => {
          const failedUrl = new URL(request.url());
          const error = request.failure()?.errorText ?? 'unknown';
          if (failedUrl.protocol === 'blob:' && error === 'net::ERR_ABORTED') {
            if (expectedBlobAborts.length < 128)
              expectedBlobAborts.push({ resourceType: request.resourceType(), protocol: 'blob:' });
            else network.failedRequests.push({ url: 'blob-overflow', error });
            return;
          }
          network.failedRequests.push({
            url: failedUrl.pathname.slice(0, 160),
            error: error.slice(0, 200),
          });
        });
        page.on('response', (response) => {
          if (response.status() >= 400)
            network.failedResponses.push({
              status: response.status(),
              url: new URL(response.url()).pathname.slice(0, 160),
            });
        });
        await mkdir(output, { recursive: true });
        const fallbackRecovery = scenario === 'gif-owned-fallback-recovery';
        await page.addInitScript(installMotionObserver, {
          forceConversionWorkerFailure: fallbackRecovery,
        });
        const cancellation = await exerciseCancellation(
          page,
          started.url,
          primaryPath,
          output,
          artifacts,
          fallbackRecovery
            ? { quality: 'medium', smartFrameSkip: 'off', minimumProgress: 74 }
            : ownerVideo
              ? { quality: 'high', smartFrameSkip: 'adaptive', minimumProgress: 74 }
              : undefined
        );
        result.cancellation = ownerVideo
          ? { ...cancellation, id: 'cancel-owner-video', inputSha256: primarySha256 }
          : cancellation;
        assert.equal(
          cancellation.effective,
          true,
          cancellation.reason ?? 'Effective cancellation missing'
        );
        const cancelled = await page.evaluate(() => {
          const observed = Reflect.get(globalThis, '__wmcMotionObserver') as {
            stopClickMs: number | null;
            idleAfterStopMs: number | null;
            workers: {
              starts: { options: Record<string, unknown> }[];
              completes: unknown[];
              terminationCalls: number;
            }[];
            workerConstructionFailures: { url: string; name: string }[];
            outputUrls: { url: string }[];
            gifPublicationCount: number;
            timeOrigin: number;
          };
          return {
            stopClickMs: observed.stopClickMs,
            idleAfterStopMs: observed.idleAfterStopMs,
            workers: observed.workers,
            workerConstructionFailures: observed.workerConstructionFailures,
            outputUrls: observed.outputUrls,
            gifPublicationCount: observed.gifPublicationCount,
            timeOrigin: performance.timeOrigin,
          };
        });
        result.cancelledWorker = cancelled;
        assert(cancelled.stopClickMs !== null && cancelled.idleAfterStopMs !== null);
        const stopToIdleMs = cancelled.idleAfterStopMs - cancelled.stopClickMs;
        result.stopToIdleMs = stopToIdleMs;
        assert(
          stopToIdleMs >= 0 && stopToIdleMs <= 500,
          'Stop-to-idle exceeded the frozen 500 ms budget'
        );
        if (fallbackRecovery) {
          assert(wasmAsset, 'Built GIF WASM asset was absent');
          result.gifWasmRequestsAtCancellation = wasmAssetRequests();
          assert(
            wasmAssetRequests().paths.includes(wasmAsset.path),
            'The cancelled fallback did not load the source-bound GIF WASM asset'
          );
          assert.deepEqual(cancelled.workers, [], 'Fallback created a conversion Worker');
          assert.equal(cancelled.workerConstructionFailures.length, 1);
          assert.equal(cancelled.workerConstructionFailures[0]?.name, 'NotSupportedError');
          assert.deepEqual(cancelled.outputUrls, [], 'Cancelled fallback published a GIF');
          assert.equal(cancelled.gifPublicationCount, 0, 'Cancelled fallback published a GIF');
        }
        const cancelledWorkers = cancelled.workers.filter((worker) =>
          worker.starts.some((start) => start.options.format === 'gif')
        );
        if (!fallbackRecovery) {
          assert.equal(cancelledWorkers.length, 1, 'Cancellation did not own one GIF Worker');
          assert.equal(
            cancelledWorkers[0]?.completes.length,
            0,
            'Cancelled Worker produced a result'
          );
          assert.equal(
            cancelledWorkers[0]?.terminationCalls,
            1,
            'Cancelled Worker was not terminated once'
          );
        }
        await selectFixture(page, smallPath);
        await chooseMotionOption(page, 'format', 'gif');
        await chooseMotionOption(page, 'quality', 'low');
        await chooseMotionOption(page, 'scale', '1');
        await chooseMotionOption(page, 'smart-frame-skip', 'low');
        const recovered = fallbackRecovery
          ? await measureFallback(page, workloads[1]!)
          : attachDeliveryEvidence(
              await measureMotion(page, workloads[1]!, 'warm', 0, wasmAsset, additionalWasmAssets)
            );
        result.recovery = recovered;
        assert(
          Math.abs(recovered.decoded.durationUs - 1_000_000) <= 250_000,
          'Recovery GIF missed the source duration'
        );
        assert.equal(await page.evaluate(() => performance.timeOrigin), cancelled.timeOrigin);
        if (fallbackRecovery) {
          const after = await page.evaluate(() => {
            const observed = Reflect.get(globalThis, '__wmcMotionObserver') as {
              workers: unknown[];
              workerConstructionFailures: unknown[];
              outputUrls: unknown[];
              gifPublicationCount: number;
            };
            return {
              workers: observed.workers.length,
              rejections: observed.workerConstructionFailures.length,
              publications: observed.gifPublicationCount,
            };
          });
          assert.deepEqual(after, { workers: 0, rejections: 2, publications: 1 });
          result.routeEvidence = after;
          result.browserVersion = browser.version();
        } else {
          const stale = await page.evaluate(() => {
            const observed = Reflect.get(globalThis, '__wmcMotionObserver') as {
              workers: { completes: unknown[]; terminationCalls: number }[];
            };
            return observed.workers[0];
          });
          assert.equal(stale?.completes.length, 0, 'Cancelled Worker completed after recovery');
          assert.equal(stale?.terminationCalls, 1, 'Cancelled Worker termination changed');
        }
        await assertMediaNetworkDiagnostics(output, network);
        result = { ...result, status: 'passed' };
        return { profile: scenario, ...result };
      } catch (error) {
        result = { ...result, status: 'failed', error: String(error) };
        if (error instanceof AggregateError)
          result.errorDetails = error.errors.map((entry) => describeMediaFailure(entry));
        failure = error;
        failed = true;
      } finally {
        await finishMotionProfile({
          context,
          server: started.server,
          output,
          evidencePath,
          result,
          assetRequests,
          wasmAssetRequests,
          failed,
          failure,
        });
      }
    }
    let failure: unknown;
    let failed = false;
    try {
      const measured = await exerciseMotionSignature(
        browser,
        started.url,
        scenario === 'gif-quantization-primary' || scenario === 'gif-quantization-default'
          ? [workloads[2]!]
          : scenario === 'gif-quantization-secondary'
            ? [workloads[0]!]
            : scenario === 'gif-quantization-small'
              ? [workloads[1]!]
              : workloads,
        async (sample) => {
          samples.push(attachDeliveryEvidence(sample));
          await mkdir(output, { recursive: true });
          await writeFile(
            evidencePath,
            `${JSON.stringify({ ...result, status: 'running', samples, staticServerJsAssetRequests: assetRequests(), staticServerWasmAssetRequests: wasmAssetRequests() }, null, 2)}\n`
          );
        },
        output,
        diagnostics,
        quantizationScenario ? 'single-pair' : 'three-pair-cohort',
        wasmAsset,
        additionalWasmAssets
      );
      result = { ...result, ...measured, scenario };
      return { profile: scenario, ...result };
    } catch (error) {
      result = { ...result, status: 'failed', error: String(error) };
      if (error instanceof AggregateError)
        result.errorDetails = error.errors.map((entry) => describeMediaFailure(entry));
      failure = error;
      failed = true;
    } finally {
      await finishMotionProfile({
        context: undefined,
        server: started.server,
        output,
        evidencePath,
        result,
        assetRequests,
        wasmAssetRequests,
        failed,
        failure,
      });
    }
  }
  const nativeUiSelector = resolve(bundleRoot, 'validation/windows/inputs/native-ui.json');
  let nativeUiSelectorText: string | undefined;
  try {
    nativeUiSelectorText = await readFile(nativeUiSelector, 'utf8');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  if (nativeUiSelectorText !== undefined) {
    assert.deepEqual(JSON.parse(nativeUiSelectorText), { scenario: 'native-ui' });
    const selected = await readdir(resolve(bundleRoot, 'validation/windows/inputs'));
    assert.deepEqual(
      selected.filter((name) => name.endsWith('.json') && name !== 'native-ui.json'),
      [],
      'Native UI qualification requires one focused selector'
    );
    const fixturePath = await validateBundleFile(bundleRoot, SMALL_FIXTURE);
    const started = await startStaticServer(bundleRoot);
    let context: BrowserContext | undefined;
    let page: Page | undefined;
    const observations: Record<string, unknown> = {
      scenario: 'native-ui',
      status: 'running',
      phase: 'setup',
      browserVersion: browser.version(),
    };
    const errors: string[] = [];
    try {
      context = await browser.newContext({ locale: 'en-US', colorScheme: 'light' });
      page = await context.newPage();
      page.on('pageerror', (error) => errors.push(error.message));
      page.on('console', (message) => {
        if (message.type() === 'error') errors.push(message.text().slice(0, 300));
      });
      observations.document = await loadApplication(page, started.url);
      observations.checks = await exerciseNativeUi(page, fixturePath, output, (phase) => {
        observations.phase = phase;
      });
      await page.screenshot({ path: join(output, 'native-ui.png'), fullPage: true });
      observations.phase = 'chrome-zoom';
      observations.chromeZoom = await exerciseNativeTooltipZoom(
        browser,
        bundleRoot,
        started.url,
        output
      );
      observations.unexpectedErrors = errors;
      assert.deepEqual(errors, [], 'Unexpected browser errors during native UI qualification');
      observations.status = 'passed';
      return { profile: 'native-ui', ...observations };
    } catch (error) {
      observations.status = 'failed';
      observations.failure = error instanceof Error ? error.message : String(error);
      if (page && !page.isClosed()) {
        try {
          observations.failureContext = await page.evaluate(() => ({
            url: location.href,
            locale: document.documentElement.lang,
            direction: document.documentElement.dir,
            activeElement: document.activeElement?.outerHTML.slice(0, 300),
            tooltipCount: document.querySelectorAll('[role="tooltip"]').length,
          }));
        } catch (diagnosticError) {
          observations.failureContextError = String(diagnosticError);
        }
        try {
          await page.screenshot({ path: join(output, 'native-ui-failure.png'), fullPage: true });
          observations.failureScreenshot = 'native-ui-failure.png';
        } catch (diagnosticError) {
          observations.failureScreenshotError = String(diagnosticError);
        }
      }
      throw error;
    } finally {
      await writeFile(join(output, 'native-ui.json'), `${JSON.stringify(observations, null, 2)}\n`);
      await context?.close();
      await closeServer(started.server);
    }
  }
  const optionSelectorPath = resolve(
    bundleRoot,
    'validation/windows/inputs/conversion-option-contract.json'
  );
  let optionSelectorText: string | undefined;
  try {
    optionSelectorText = await readFile(optionSelectorPath, 'utf8');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  if (optionSelectorText !== undefined) {
    assert.deepEqual(JSON.parse(optionSelectorText), { scenario: 'conversion-option-contract' });
    const selected = await readdir(resolve(bundleRoot, 'validation/windows/inputs'));
    const others = [
      'analysis-worker-recovery.json',
      'app-update.json',
      'narrow-output.json',
      'output-finalization-v2.json',
      'output-finalization.json',
      'packet-lookup.json',
      'preview-retry.json',
      'recovery.json',
      'selection-preview.json',
      'service-worker-handoff.json',
      'settings-schema.json',
      'trim-submission.json',
      'webp-initialization.json',
    ].filter((name) => selected.includes(name));
    assert.deepEqual(others, [], 'Conversion option contract requires one focused selector');
    const fixturePath = await validateBundleFile(bundleRoot, SMALL_FIXTURE);
    const fixtureBytes = await readFile(fixturePath);
    const outputContractPath = await validateBundleFile(bundleRoot, OUTPUT_CONTRACT);
    const outputContractBytes = await readFile(outputContractPath);
    const outputContract: unknown = JSON.parse(outputContractBytes.toString('utf8'));
    assertOutputContractConfig(outputContract);
    const gifContract = outputContract.cases.find((entry) => entry.id === 'cfr-trim-gif');
    assert(gifContract, 'Missing source-bound CFR GIF output contract');
    const gifFixturePath = await validateBundleFile(bundleRoot, gifContract.fixture);
    const gifFixtureBytes = await readFile(gifFixturePath);
    const build = await readBuild(bundleRoot, 'dist', validateBundleFile, {
      verifyInventory: true,
      exactInventory: true,
    });
    const started = await startStaticServer(bundleRoot);
    const evidencePath = join(output, 'conversion-option-contract.json');
    const checks: Record<string, unknown>[] = [];
    const artifacts: Artifact[] = [];
    const browserErrors: Array<{
      route: string;
      pageErrors: string[];
      consoleErrors: string[];
    }> = [];
    const result: Record<string, unknown> = {
      scenario: 'conversion-option-contract',
      status: 'running',
      build,
      fixture: { path: SMALL_FIXTURE, bytes: fixtureBytes.length, sha256: sha256(fixtureBytes) },
      gifFixture: {
        path: gifContract.fixture,
        bytes: gifFixtureBytes.length,
        sha256: sha256(gifFixtureBytes),
      },
      outputContract: { path: OUTPUT_CONTRACT, sha256: sha256(outputContractBytes) },
      checks,
      artifacts,
      browserErrors,
    };
    try {
      await mkdir(output, { recursive: true });
      function watchBrowserErrors(page: Page, route: string) {
        const observed = { route, pageErrors: [] as string[], consoleErrors: [] as string[] };
        browserErrors.push(observed);
        page.on('pageerror', (error) => observed.pageErrors.push(error.message));
        page.on('console', (message) => {
          if (message.type() === 'error') observed.consoleErrors.push(message.text());
        });
      }
      async function convertSmall(
        page: Page,
        format: 'gif' | 'webp',
        scale: '0.5' | '0.25' | '720p' = '0.5'
      ) {
        await page.emulateMedia({ reducedMotion: 'no-preference' });
        await loadApplication(page, started.url);
        await selectFixture(page, fixturePath);
        await chooseOption(page, 'format', format);
        await chooseOption(page, 'quality', 'low');
        await chooseOption(page, 'scale', scale);
        if (scale === '0.25') {
          await page.getByTestId('sharing-settings').locator('summary').click();
          assert(
            await page.getByTestId('sharing-settings-button').isDisabled(),
            'Sharing must preserve a smaller output'
          );
        }
        await chooseOption(page, 'smart-frame-skip', 'off');
        await page.locator('[data-testid="convert-button"]').click();
        await proceedIfPrompted(page);
        await waitForConversionOutcome(page, CONVERSION_TIMEOUT_MS);
        const download = page.waitForEvent('download', { timeout: 30_000 });
        await page.locator('[data-testid="download-result-button"]').click();
        const bytes = await readDownload(await download);
        validateOutput(bytes, format);
        const image = page.locator('[data-testid="result-image"]');
        await image.waitFor({ state: 'visible', timeout: 30_000 });
        await page.waitForFunction(
          () => {
            const image = document.querySelector('[data-testid="result-image"]');
            return image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0;
          },
          undefined,
          { timeout: 30_000 }
        );
        const dimensions = await image.evaluate((element) => {
          if (!(element instanceof HTMLImageElement)) throw new Error('Result is not an image');
          return { width: element.naturalWidth, height: element.naturalHeight };
        });
        const expected = {
          '0.5': { width: 80, height: 45 },
          '0.25': { width: 40, height: 22 },
          '720p': { width: 160, height: 90 },
        };
        assert.deepEqual(dimensions, expected[scale]);
        return { bytes, dimensions };
      }
      async function retainOutput(
        label: string,
        format: 'gif' | 'webp',
        converted: Awaited<ReturnType<typeof convertSmall>>
      ) {
        const file = `conversion-option-${label}.${format}`;
        await writeFile(join(output, file), converted.bytes);
        const digest = sha256(converted.bytes);
        artifacts.push({
          kind: 'conversion-option-media',
          file,
          bytes: converted.bytes.length,
          sha256: digest,
        });
        return {
          format,
          file,
          bytes: converted.bytes.length,
          sha256: digest,
          dimensions: converted.dimensions,
        };
      }

      const gifContext = await browser.newContext({
        locale: 'en-US',
        serviceWorkers: 'block',
        viewport: { width: 1280, height: 900 },
      });
      try {
        const gifPage = await gifContext.newPage();
        watchBrowserErrors(gifPage, 'gif-worker');
        await installAppWorkerObserver(gifPage);
        await gifPage.emulateMedia({ reducedMotion: 'no-preference' });
        const gradient = await convertSmall(gifPage, 'gif');
        const gradientOutput = await retainOutput('gif-worker-gradient', 'gif', gradient);
        const gradientDelaysCs = parseGifDelaysCs(gradient.bytes);
        const gradientCheck: Record<string, unknown> = {
          id: 'gif-app-worker-gradient',
          output: gradientOutput,
          gifDelaysCs: gradientDelaysCs,
          gifDurationMs: gradientDelaysCs.reduce((sum, delay) => sum + delay, 0) * 10,
        };
        checks.push(gradientCheck);
        const gradientRoute = await readAppWorkerObservation(gifPage, {
          quality: 'low',
          scale: 0.5,
          trimStart: 0,
          trimEnd: 0,
          smartFrameSkip: 'off',
        });
        gradientCheck.route = gradientRoute;
        assert.equal(new URL(gradientRoute.url).origin, new URL(started.url).origin);
        assert(
          build.state.files.some((file) => `/${file.path}` === new URL(gradientRoute.url).pathname),
          'App conversion Worker is absent from the verified build inventory'
        );
        assert.equal(gradientRoute.completes[0]?.outputBytes, gradientOutput.bytes);
        assert.equal(gradientRoute.completes[0]?.sha256, gradientOutput.sha256);
        gradientCheck.invalid = await exerciseInvalidWorkerOptions(gifPage, gradientRoute.url);
        await recordScreenshot(gifPage, output, 'conversion-option-gif-worker.png', artifacts);

        const check: Record<string, unknown> = { id: 'gif-app-worker-cfr' };
        checks.push(check);
        const converted = await convertOutputContract(
          gifPage,
          started.url,
          gifFixturePath,
          gifContract,
          outputContract.markers,
          output,
          artifacts,
          true,
          'wmc-media-cfr-trim-gif-worker.gif'
        );
        check.output = converted.output;
        check.decoded = converted.decoded;
        check.gifDelaysCs = converted.gifDelaysCs;
        check.exactOracle = converted.exactOracle;
        const route = await readAppWorkerObservation(gifPage, {
          quality: gifContract.settings.quality,
          scale: Number(gifContract.settings.scale),
          trimStart: gifContract.settings.trimStart,
          trimEnd: gifContract.settings.trimEnd,
          smartFrameSkip: gifContract.settings.smartFrameSkip,
        });
        check.route = route;
        assert.equal(new URL(route.url).origin, new URL(started.url).origin);
        assert(
          build.state.files.some((file) => `/${file.path}` === new URL(route.url).pathname),
          'App conversion Worker is absent from the verified build inventory'
        );
        assert.equal(route.completes[0]?.outputBytes, converted.output.bytes);
        assert.equal(route.completes[0]?.sha256, converted.output.sha256);
      } finally {
        await gifContext.close();
      }

      const fallbackContext = await browser.newContext({
        locale: 'en-US',
        serviceWorkers: 'block',
        viewport: { width: 1280, height: 900 },
      });
      try {
        const fallbackPage = await fallbackContext.newPage();
        watchBrowserErrors(fallbackPage, 'gif-main-thread');
        await installUnavailableWorkerObserver(fallbackPage);
        await fallbackPage.emulateMedia({ reducedMotion: 'no-preference' });
        const gradient = await convertSmall(fallbackPage, 'gif');
        const gradientOutput = await retainOutput('gif-main-gradient', 'gif', gradient);
        const gradientDelaysCs = parseGifDelaysCs(gradient.bytes);
        const gradientCheck: Record<string, unknown> = {
          id: 'gif-main-thread-gradient',
          output: gradientOutput,
          gifDelaysCs: gradientDelaysCs,
          gifDurationMs: gradientDelaysCs.reduce((sum, delay) => sum + delay, 0) * 10,
        };
        checks.push(gradientCheck);
        gradientCheck.route = await readUnavailableWorkerObservation(fallbackPage);
        await recordScreenshot(fallbackPage, output, 'conversion-option-gif-main.png', artifacts);

        const check: Record<string, unknown> = { id: 'gif-main-thread-cfr' };
        checks.push(check);
        const converted = await convertOutputContract(
          fallbackPage,
          started.url,
          gifFixturePath,
          gifContract,
          outputContract.markers,
          output,
          artifacts,
          true,
          'wmc-media-cfr-trim-gif-main.gif'
        );
        check.output = converted.output;
        check.decoded = converted.decoded;
        check.gifDelaysCs = converted.gifDelaysCs;
        check.exactOracle = converted.exactOracle;
        const route = await readUnavailableWorkerObservation(fallbackPage);
        check.route = route;
      } finally {
        await fallbackContext.close();
      }

      const webpContext = await browser.newContext({
        locale: 'en-US',
        serviceWorkers: 'block',
        viewport: { width: 1280, height: 900 },
      });
      try {
        const webpPage = await webpContext.newPage();
        watchBrowserErrors(webpPage, 'webp-serial-canvas');
        await installUnavailableWorkerObserver(webpPage);
        const converted = await convertSmall(webpPage, 'webp');
        const retainedOutput = await retainOutput('webp-serial', 'webp', converted);
        const check: Record<string, unknown> = {
          id: 'webp-native-serial-canvas',
          output: retainedOutput,
        };
        checks.push(check);
        const route = await readMainThreadWebpObservation(webpPage);
        check.route = route;
        await recordScreenshot(webpPage, output, 'conversion-option-webp-serial.png', artifacts);
      } finally {
        await webpContext.close();
      }
      for (const scale of ['0.25', '720p'] as const) {
        const page = await browser.newPage({
          locale: 'en-US',
          serviceWorkers: 'block',
          viewport: { width: 390, height: 844 },
        });
        try {
          watchBrowserErrors(page, 'webp-parallel-' + scale);
          const workers = new Set<string>();
          page.on('worker', (worker) => {
            const url = new URL(worker.url());
            if (
              url.origin === new URL(started.url).origin &&
              /^\/assets\/webp-encoder-worker-[\w-]+\.js$/.test(url.pathname)
            )
              workers.add(url.pathname);
          });
          const converted = await convertSmall(page, 'webp', scale);
          assert.equal(workers.size, 1, 'Expected the built parallel Canvas worker asset');
          assert(build.state.files.some((file) => workers.has('/' + file.path)));
          assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
          const label = scale === '0.25' ? 'webp-quarter' : 'webp-fit';
          checks.push({ id: label, scale, output: await retainOutput(label, 'webp', converted) });
          await recordScreenshot(page, output, 'conversion-option-' + label + '.png', artifacts);
        } finally {
          await page.close();
        }
      }
      for (const observed of browserErrors) {
        assert.deepEqual(observed.pageErrors, [], `${observed.route} emitted page errors`);
        assert.deepEqual(observed.consoleErrors, [], `${observed.route} emitted console errors`);
      }
      result.status = 'passed';
      return { profile: 'conversion-option-contract', ...result };
    } catch (error) {
      result.status = 'failed';
      result.failure = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      await closeServer(started.server);
      await mkdir(output, { recursive: true });
      await writeFile(evidencePath, `${JSON.stringify(result, null, 2)}\n`);
    }
  }
  const recoverySelector = resolve(
    bundleRoot,
    'validation/windows/inputs/analysis-worker-recovery.json'
  );
  let recoveryText: string | undefined;
  try {
    recoveryText = await readFile(recoverySelector, 'utf8');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  if (recoveryText !== undefined) {
    const selector: unknown = JSON.parse(recoveryText);
    const cancellationOnly =
      JSON.stringify(selector) === JSON.stringify({ scenario: 'worker-cancellation' });
    if (!cancellationOnly) assert.deepEqual(selector, { scenario: 'analysis-worker-recovery' });
    const selected = await readdir(resolve(bundleRoot, 'validation/windows/inputs'));
    assert.deepEqual(
      [
        'narrow-output.json',
        'selection-preview.json',
        'preview-retry.json',
        'trim-submission.json',
        'webp-initialization.json',
        'service-worker-handoff.json',
        'recovery.json',
        'app-update.json',
        'packet-lookup.json',
        'output-finalization.json',
        'output-finalization-v2.json',
        'settings-schema.json',
      ].filter((name) => selected.includes(name)),
      [],
      'Remove other focused selectors'
    );
    const fixture = await validateBundleFile(bundleRoot, 'public/test-video-ci-h264.mp4');
    const started = await startStaticServer(bundleRoot);
    const checks: Record<string, unknown> = {};
    try {
      const scenarios = cancellationOnly
        ? ([
            [
              'worker-cancellation',
              (page: Page, url: string, path: string) =>
                exerciseWorkerRecovery(page, url, path, true),
            ],
          ] as const)
        : ([
            ['analysis', exerciseAnalysisRecovery],
            ['worker', exerciseWorkerRecovery],
          ] as const);
      for (const [name, exercise] of scenarios) {
        const context = await browser.newContext({
          locale: 'en-US',
          serviceWorkers: 'block',
          viewport: { width: 1280, height: 900 },
        });
        try {
          const page = await context.newPage();
          checks[name] = await exercise(page, started.url, fixture);
          await page.screenshot({
            path: join(output, `analysis-worker-${name}.png`),
            fullPage: true,
          });
        } finally {
          await context.close();
        }
      }
      return {
        profile: cancellationOnly ? 'worker-cancellation' : 'analysis-worker-recovery',
        status: 'passed',
        checks,
      };
    } finally {
      await closeServer(started.server);
      await writeFile(
        join(output, 'analysis-worker-recovery.json'),
        JSON.stringify({ checks }, null, 2)
      );
    }
  }
  const schemaSelector = resolve(bundleRoot, 'validation/windows/inputs/settings-schema.json');
  let schemaSelectorText: string | undefined;
  try {
    schemaSelectorText = await readFile(schemaSelector, 'utf8');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  if (schemaSelectorText !== undefined) {
    assert.deepEqual(JSON.parse(schemaSelectorText), { scenario: 'settings-schema' });
    const selected = await readdir(resolve(bundleRoot, 'validation/windows/inputs'));
    const conflictingSelectors = [
      'narrow-output.json',
      'selection-preview.json',
      'preview-retry.json',
      'trim-submission.json',
      'webp-initialization.json',
      'service-worker-handoff.json',
      'recovery.json',
      'app-update.json',
      'packet-lookup.json',
      'output-finalization.json',
      'output-finalization-v2.json',
    ].filter((name) => selected.includes(name));
    assert.deepEqual(
      conflictingSelectors,
      [],
      'Settings-schema qualification requires one focused selector'
    );
    const started = await startStaticServer(bundleRoot);
    let context: BrowserContext | undefined;
    let oldContext: BrowserContext | undefined;
    const observations: Record<string, unknown> = {
      scenario: 'settings-schema',
      status: 'running',
    };
    const errors: string[] = [];
    try {
      context = await browser.newContext({ locale: 'en-US' });
      oldContext = await browser.newContext({ locale: 'en-US' });
      for (const browserContext of [context, oldContext]) {
        browserContext.on('page', (page) => {
          page.on('pageerror', (error) => errors.push(error.message));
          page.on('console', (message) => {
            if (message.type() === 'error') errors.push(message.text().slice(0, 300));
          });
        });
      }
      const futurePage = await context.newPage();
      await seedFutureSettings(futurePage);
      await loadApplication(futurePage, started.url);
      observations.future = await observeFutureSettings(futurePage);
      await futurePage.screenshot({
        path: join(output, 'settings-schema-future.png'),
        fullPage: true,
      });
      const oldPage = await oldContext.newPage();
      await loadApplication(oldPage, started.url);
      const writer = await oldContext.newPage();
      await writer.goto(started.url, { waitUntil: 'domcontentloaded' });
      observations.olderTab = await observeOlderTab(oldPage, writer);
      observations.languagePreference = await observeLanguagePreference(futurePage);
      await futurePage.screenshot({
        path: join(output, 'settings-schema-language-ar.png'),
        fullPage: true,
      });
      observations.unexpectedConsoleErrors = errors;
      assert.deepEqual(errors, [], 'Unexpected browser errors during settings qualification');
      observations.status = 'passed';
      return { profile: 'settings-schema', ...observations };
    } catch (error) {
      observations.status = 'failed';
      observations.failure = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      await writeFile(
        join(output, 'settings-schema.json'),
        `${JSON.stringify(observations, null, 2)}\n`
      );
      await context?.close();
      await oldContext?.close();
      await closeServer(started.server);
    }
  }
  const finalizationSelector = resolve(
    bundleRoot,
    'validation/windows/inputs/output-finalization.json'
  );
  const finalizationV2Selector = resolve(
    bundleRoot,
    'validation/windows/inputs/output-finalization-v2.json'
  );
  let finalizationSelectorText: string | undefined;
  let finalizationV2SelectorText: string | undefined;
  try {
    finalizationSelectorText = await readFile(finalizationSelector, 'utf8');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  try {
    finalizationV2SelectorText = await readFile(finalizationV2Selector, 'utf8');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  assert(
    finalizationSelectorText === undefined || finalizationV2SelectorText === undefined,
    'Conflicting output-finalization selectors'
  );
  const finalizationV2 = finalizationV2SelectorText !== undefined;
  const selectedFinalizationText = finalizationV2SelectorText ?? finalizationSelectorText;
  if (selectedFinalizationText !== undefined) {
    const scenario = finalizationV2
      ? OUTPUT_FINALIZATION_V2_SCENARIO
      : OUTPUT_FINALIZATION_SCENARIO;
    assert.deepEqual(JSON.parse(selectedFinalizationText), { scenario });
    for (const other of [
      'packet-lookup.json',
      'narrow-output.json',
      'selection-preview.json',
      'preview-retry.json',
      'trim-submission.json',
      'webp-initialization.json',
      'service-worker-handoff.json',
      'app-update.json',
      'recovery.json',
    ]) {
      await assert.rejects(stat(resolve(bundleRoot, 'validation/windows/inputs', other)), {
        code: 'ENOENT',
      });
    }
    const smallPath = await validateBundleFile(bundleRoot, SMALL_FIXTURE);
    const largePath = await validateBundleFile(
      bundleRoot,
      finalizationV2 ? OUTPUT_FINALIZATION_V2_FIXTURE : OUTPUT_FINALIZATION_FIXTURE
    );
    const largeSha256 = finalizationV2
      ? 'd50e66f509de3858eeb6ecc1863a75117d28faab9f93a86c13337e8ea0da36a5'
      : '6133c0de0831fe6ef3d48e9d3f9aec288de4a6cbd1741a9d0c2f5372903fcbec';
    assert.equal(
      sha256(await readFile(smallPath)),
      'de4c15ff513d41c964eadb5d45ce08030b2a94eea501e9f86edfd8a301e1411e'
    );
    assert.equal(sha256(await readFile(largePath)), largeSha256);
    const build = await readBuild(bundleRoot, 'dist', validateBundleFile, {
      verifyInventory: true,
      exactInventory: true,
    });
    const started = await startStaticServer(bundleRoot);
    const samples: unknown[] = [];
    const evidencePath = join(output, 'output-finalization.json');
    let result: unknown = {
      scenario,
      status: 'started',
      build,
      samples,
    };
    try {
      const measured = await exerciseOutputFinalization(
        browser,
        started.url,
        [
          {
            id: 'small',
            path: smallPath,
            inputSha256: 'de4c15ff513d41c964eadb5d45ce08030b2a94eea501e9f86edfd8a301e1411e',
            quality: 'low',
            scale: '0.5',
          },
          {
            id: 'large',
            path: largePath,
            inputSha256: largeSha256,
            quality: 'high',
            scale: '1',
            ...(finalizationV2 ? { outputWidth: 1024, outputHeight: 576 } : {}),
          },
        ],
        async (sample) => {
          samples.push(sample);
          await mkdir(output, { recursive: true });
          await writeFile(
            evidencePath,
            `${JSON.stringify({ scenario, status: 'running', build, samples }, null, 2)}\n`
          );
        }
      );
      result = { ...measured, scenario, build };
      return result;
    } catch (error) {
      result = {
        scenario,
        status: 'failed',
        build,
        samples,
        error: String(error),
      };
      throw error;
    } finally {
      await closeServer(started.server);
      await mkdir(output, { recursive: true });
      await writeFile(evidencePath, `${JSON.stringify(result, null, 2)}\n`);
    }
  }
  const lookupSelector = resolve(bundleRoot, 'validation/windows/inputs/packet-lookup.json');
  let lookupSelectorText: string | undefined;
  try {
    lookupSelectorText = await readFile(lookupSelector, 'utf8');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  if (lookupSelectorText !== undefined) {
    assert.deepEqual(JSON.parse(lookupSelectorText), { scenario: 'packet-lookup' });
    for (const other of [
      'narrow-output.json',
      'selection-preview.json',
      'preview-retry.json',
      'trim-submission.json',
      'webp-initialization.json',
      'service-worker-handoff.json',
      'app-update.json',
      'recovery.json',
    ]) {
      await assert.rejects(stat(resolve(bundleRoot, 'validation/windows/inputs', other)), {
        code: 'ENOENT',
      });
    }
    const config: unknown = JSON.parse(
      await readFile(await validateBundleFile(bundleRoot, OUTPUT_CONTRACT), 'utf8')
    );
    assertOutputContractConfig(config);
    const contracts = ['fragmented-no-index-trim-gif', 'cluster-trim-webp'].map((id) => {
      const contract = config.cases.find((entry) => entry.id === id);
      assert(contract, `Missing packet lookup output contract: ${id}`);
      return contract;
    });
    const started = await startStaticServer(bundleRoot);
    let context: BrowserContext | undefined;
    const artifacts: Artifact[] = [];
    const checks: unknown[] = [];
    const diagnostics: MediaNetworkDiagnostics = {
      pageErrors: [],
      consoleErrors: [],
      failedRequests: [],
      failedResponses: [],
    };
    let failure: MediaProfileFailure | undefined;
    try {
      context = await browser.newContext({
        acceptDownloads: true,
        locale: 'en-US',
        viewport: { width: 1280, height: 900 },
      });
      const page = await context.newPage();
      page.on('pageerror', (error) => diagnostics.pageErrors.push(error.message));
      page.on('console', (message) => {
        if (message.type() === 'error') diagnostics.consoleErrors.push(message.text());
      });
      page.on('requestfailed', (request) => {
        const url = new URL(request.url());
        const error = request.failure()?.errorText ?? 'unknown';
        if (url.protocol === 'blob:' && error === 'net::ERR_ABORTED') return;
        diagnostics.failedRequests.push({ url: url.pathname, error });
      });
      page.on('response', (response) => {
        if (response.status() >= 400) {
          diagnostics.failedResponses.push({
            status: response.status(),
            url: new URL(response.url()).pathname,
          });
        }
      });
      checks.push(await loadApplication(page, started.url));
      checks.push(await observeEnvironment(page, browser));
      for (const contract of contracts) {
        checks.push(
          await convertOutputContract(
            page,
            started.url,
            await validateBundleFile(bundleRoot, contract.fixture),
            contract,
            config.markers,
            output,
            artifacts
          )
        );
        await recordScreenshot(page, output, `packet-lookup-${contract.id}.png`, artifacts);
      }
      const cancellation = await exerciseCancellation(
        page,
        started.url,
        await validateBundleFile(bundleRoot, CANCELLATION_FIXTURE),
        output,
        artifacts
      );
      assert.equal(cancellation.status, 'passed', 'Cancellation was not exercised');
      assert.equal(cancellation.effective, true);
      checks.push(cancellation);
      const documentIdentity = await page.evaluate(() => performance.timeOrigin);
      const recoveryContract = { ...contracts[0]!, id: 'fragmented-no-index-after-cancellation' };
      checks.push(
        await convertOutputContract(
          page,
          started.url,
          await validateBundleFile(bundleRoot, recoveryContract.fixture),
          recoveryContract,
          config.markers,
          output,
          artifacts,
          false
        )
      );
      assert.equal(await page.evaluate(() => performance.timeOrigin), documentIdentity);
      checks.push({ id: 'same-document-after-cancellation', status: 'passed' });
      await assertMediaNetworkDiagnostics(output, diagnostics);
      return { profile: 'packet-lookup', status: 'passed', checks, artifacts };
    } catch (error) {
      failure = { error };
      throw error;
    } finally {
      try {
        await writeFile(
          join(output, 'packet-lookup.json'),
          JSON.stringify({ checks, artifacts }, null, 2)
        );
      } catch (error) {
        failure ??= { error };
      }
      await finishMediaProfile({
        context,
        server: started.server,
        outputRoot: output,
        diagnostics,
        failure,
      });
    }
  }
  const narrowSelector = resolve(bundleRoot, 'validation/windows/inputs/narrow-output.json');
  let narrowSelectorText: string | undefined;
  try {
    narrowSelectorText = await readFile(narrowSelector, 'utf8');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  if (narrowSelectorText !== undefined) {
    const selector: unknown = JSON.parse(narrowSelectorText);
    assert.deepEqual(selector, { scenario: NARROW_OUTPUT_SCENARIO });
    for (const other of [
      'selection-preview.json',
      'preview-retry.json',
      'trim-submission.json',
      'webp-initialization.json',
      'service-worker-handoff.json',
      'recovery.json',
      'app-update.json',
    ]) {
      const path = resolve(bundleRoot, 'validation/windows/inputs', other);
      try {
        assert.equal((await stat(path)).isFile(), false, `Conflicting Windows selector: ${other}`);
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
      }
    }
    const bundle: unknown = JSON.parse(await readFile(join(bundleRoot, 'bundle.json'), 'utf8'));
    assert(isRecord(bundle));
    assert.equal(bundle.browser, 'chrome', 'Narrow-output requires installed Chrome');
    assert.equal(bundle.mode, 'desktop', 'Actual Chrome zoom requires headed desktop mode');
    const paths = {
      main: await validateBundleFile(
        bundleRoot,
        `validation/windows/inputs/${NARROW_OUTPUT_FIXTURE}`
      ),
      cancel: await validateBundleFile(
        bundleRoot,
        `validation/windows/inputs/${NARROW_CANCEL_FIXTURE}`
      ),
      manifest: await validateBundleFile(
        bundleRoot,
        'validation/windows/inputs/narrow-output-fixtures.json'
      ),
    };
    const started = await startStaticServer(bundleRoot);
    try {
      return await exerciseNarrowOutput(browser, bundleRoot, started.url, paths, output);
    } finally {
      await closeServer(started.server);
    }
  }
  const previewRetrySelector = resolve(bundleRoot, 'validation/windows/inputs/preview-retry.json');
  let previewRetrySelectorText: string | undefined;
  try {
    previewRetrySelectorText = await readFile(previewRetrySelector, 'utf8');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  if (previewRetrySelectorText !== undefined) {
    const selector: unknown = JSON.parse(previewRetrySelectorText);
    assert.deepEqual(selector, { scenario: 'preview-retry' });
    for (const other of [
      'narrow-output.json',
      'selection-preview.json',
      'trim-submission.json',
      'webp-initialization.json',
      'service-worker-handoff.json',
      'recovery.json',
      'app-update.json',
    ]) {
      const path = resolve(bundleRoot, 'validation/windows/inputs', other);
      try {
        assert.equal((await stat(path)).isFile(), false, `Conflicting Windows selector: ${other}`);
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
      }
    }
    const fixture = await validateBundleFile(
      bundleRoot,
      'validation/windows/inputs/trim-submission.mp4'
    );
    const started = await startStaticServer(bundleRoot);
    try {
      return await exercisePreviewRetry(browser, started.url, fixture, output);
    } finally {
      await closeServer(started.server);
    }
  }
  const selectionSelector = resolve(bundleRoot, 'validation/windows/inputs/selection-preview.json');
  let selectionSelectorText: string | undefined;
  try {
    selectionSelectorText = await readFile(selectionSelector, 'utf8');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  if (selectionSelectorText !== undefined) {
    const selector: unknown = JSON.parse(selectionSelectorText);
    assert.deepEqual(selector, { scenario: 'selection-preview' });
    const fixture = await validateBundleFile(
      bundleRoot,
      'validation/windows/inputs/trim-submission.mp4'
    );
    const matroska = await validateBundleFile(
      bundleRoot,
      'public/test-video-matroska-metadata.mkv'
    );
    const started = await startStaticServer(bundleRoot);
    try {
      return await exerciseSelectionPreviewBaseline(
        browser,
        started.url,
        fixture,
        matroska,
        output
      );
    } finally {
      await closeServer(started.server);
    }
  }
  const trimSelector = resolve(bundleRoot, 'validation/windows/inputs/trim-submission.json');
  let trimSelectorText: string | undefined;
  try {
    trimSelectorText = await readFile(trimSelector, 'utf8');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  if (trimSelectorText !== undefined) {
    const selector: unknown = JSON.parse(trimSelectorText);
    assert.deepEqual(selector, { scenario: 'trim-submission' });
    const fixture = await validateBundleFile(
      bundleRoot,
      'validation/windows/inputs/trim-submission.mp4'
    );
    const started = await startStaticServer(bundleRoot);
    try {
      return await exerciseTrimSubmission(browser, started.url, fixture, output);
    } finally {
      await closeServer(started.server);
    }
  }
  const webpSelector = resolve(bundleRoot, 'validation/windows/inputs/webp-initialization.json');
  let webpSelectorText: string | undefined;
  try {
    webpSelectorText = await readFile(webpSelector, 'utf8');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  if (webpSelectorText !== undefined) {
    const selector: unknown = JSON.parse(webpSelectorText);
    assert.deepEqual(selector, { scenario: 'webp-initialization' });
    const config = JSON.parse(
      await readFile(await validateBundleFile(bundleRoot, OUTPUT_CONTRACT), 'utf8')
    ) as OutputContractConfig;
    const contract = config.cases.find((entry) => entry.id === 'vfr-par-webp');
    assert(contract);
    const fixture = await validateBundleFile(bundleRoot, contract.fixture);
    const started = await startStaticServer(bundleRoot);
    const checks: unknown[] = [];
    try {
      for (const mode of ['http-failure', 'invalid-module', 'cancelled-load'] as const) {
        const context = await browser.newContext({
          locale: 'en-US',
          serviceWorkers: 'block',
          viewport: { width: 1280, height: 900 },
        });
        try {
          const page = await context.newPage();
          checks.push(
            await exerciseWebpInitialization(
              page,
              started.url,
              fixture,
              contract,
              config.markers,
              mode
            )
          );
          await page.screenshot({
            path: join(output, `webp-initialization-${mode}.png`),
            fullPage: true,
          });
        } finally {
          await context.close();
        }
      }
      return { profile: 'webp-initialization', status: 'passed', checks };
    } finally {
      await closeServer(started.server);
      await writeFile(
        join(output, 'webp-initialization.json'),
        JSON.stringify({ checks }, null, 2)
      );
    }
  }
  if (handoffConfig !== undefined) {
    const config = handoffConfig;
    assert(isRecord(config), 'Invalid service-worker handoff selector');
    const finalRemoval = config.mode === 'm5-legacy-removal';
    assert(
      config.schemaVersion === 1 && (finalRemoval || config.mode === 'service-worker-handoff')
    );
    assert.deepEqual(
      Object.keys(config).sort(),
      [
        'schemaVersion',
        'mode',
        'baselineSourceSha',
        'baselineTreeSha',
        'candidateSourceSha',
        'candidateTreeSha',
        ...(finalRemoval ? ['candidateCoreSha', 'candidateWasmSha256'] : []),
      ].sort()
    );
    for (const key of [
      'baselineSourceSha',
      'baselineTreeSha',
      'candidateSourceSha',
      'candidateTreeSha',
    ]) {
      assert(typeof config[key] === 'string' && /^[a-f0-9]{40}$/.test(config[key]));
    }
    let removal: RemovalVerification | undefined;
    if (finalRemoval) {
      const { candidateCoreSha, candidateWasmSha256 } = config;
      assert(typeof candidateCoreSha === 'string' && /^[a-f0-9]{40}$/.test(candidateCoreSha));
      assert(typeof candidateWasmSha256 === 'string' && /^[a-f0-9]{64}$/.test(candidateWasmSha256));
      const bundle: unknown = JSON.parse(await readFile(join(bundleRoot, 'bundle.json'), 'utf8'));
      assert(isRecord(bundle));
      assert.equal(
        bundle.mode,
        'desktop',
        'Owned-only removal needs the installed desktop controller'
      );
      removal = {
        coreSha: candidateCoreSha,
        wasmSha256: candidateWasmSha256,
      };
    }
    const baselinePath = 'validation/windows/inputs/service-worker-baseline';
    const outputRoot = resolve(output);
    await mkdir(outputRoot, { recursive: true });
    const diagnostics: Record<string, unknown> = {
      id: config.mode,
      status: 'running',
      browserVersion: browser.version(),
      nodeVersion: process.version,
      baselineSourceSha: config.baselineSourceSha,
      candidateSourceSha: config.candidateSourceSha,
    };
    let started: Awaited<ReturnType<typeof startStaticServer>> | undefined;
    try {
      const [baseline, candidate, smallFixture, activeFixture] = await Promise.all([
        readBuild(bundleRoot, baselinePath, validateBundleFile, {
          verifyInventory: true,
          exactInventory: true,
        }),
        readBuild(bundleRoot, 'dist', validateBundleFile, {
          verifyInventory: true,
          exactInventory: true,
        }),
        validateBundleFile(bundleRoot, 'public/test-video-ci-h264.mp4'),
        validateBundleFile(bundleRoot, 'public/test-video-ci-high-motion-120fps.mp4'),
      ]);
      assert.equal(baseline.state.sourceSha, config.baselineSourceSha);
      assert.equal(baseline.state.treeSha, config.baselineTreeSha);
      assert.equal(candidate.state.sourceSha, config.candidateSourceSha);
      assert.equal(candidate.state.treeSha, config.candidateTreeSha);
      assert.notEqual(baseline.workerSha256, candidate.workerSha256);
      const workerSource = await readFile(
        await validateBundleFile(bundleRoot, 'worker/service-worker.ts')
      );
      const candidateWorker = await readFile(
        await validateBundleFile(bundleRoot, 'dist/service-worker.js')
      );
      assert(
        candidateWorker
          .toString('utf8')
          .startsWith(`/* dropconvert-worker-source-sha256:${sha256(workerSource)} */\n`),
        'Candidate worker does not match its bundled TypeScript source'
      );
      diagnostics.baseline = {
        inventorySha256: baseline.manifestSha256,
        workerSha256: baseline.workerSha256,
      };
      diagnostics.candidate = {
        inventorySha256: candidate.manifestSha256,
        workerSha256: candidate.workerSha256,
      };
      started = await startStaticServer(bundleRoot, { recordRetirementOrigin: finalRemoval });
      const probeContext = await browser.newContext({ serviceWorkers: 'block' });
      try {
        for (const [distribution, expected] of [
          [baselinePath, baseline.workerSha256],
          ['dist', candidate.workerSha256],
        ] as const) {
          await started.setDistribution(distribution);
          const served: APIResponse = await probeContext.request.get(
            `${started.url}/service-worker.js`
          );
          assert.equal(served.status(), 200);
          assert.match(served.headers()['content-type'] ?? '', /(?:javascript|ecmascript)/i);
          assert.match(served.headers()['cache-control'] ?? '', /max-age=0.*must-revalidate/i);
          assert.equal(sha256(await served.body()), expected);
        }
      } finally {
        await probeContext.close();
      }
      const check = await exerciseOfflineRecovery(
        browser,
        started.url,
        outputRoot,
        started.setDistribution,
        bundleRoot,
        smallFixture,
        activeFixture,
        baselinePath,
        true,
        removal,
        started
      );
      diagnostics.check = check;
      diagnostics.status = 'passed';
      return diagnostics;
    } catch (error) {
      diagnostics.status = 'failed';
      diagnostics.error = String(error)
        .replaceAll(bundleRoot, '<bundle>')
        .replaceAll(outputRoot, '<evidence>');
      if (finalRemoval && started) {
        diagnostics.retirementOriginFailure = started.archivedOriginSnapshot(true);
        diagnostics.predecessorCallerOriginFailure = started.archivedOriginSnapshot('callers');
      }
      throw error;
    } finally {
      if (started) await closeServer(started.server);
      await writeFile(
        join(outputRoot, 'service-worker-handoff.json'),
        JSON.stringify(diagnostics, null, 2)
      );
    }
  }
  const recoveryConfigPath = 'validation/windows/inputs/recovery.json';
  let recoveryPresent = false;
  try {
    recoveryPresent = (await stat(resolve(bundleRoot, recoveryConfigPath))).isFile();
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  if (recoveryPresent) {
    const selector = await validateBundleFile(bundleRoot, recoveryConfigPath);
    const config: unknown = JSON.parse(await readFile(selector, 'utf8'));
    const outputRoot = resolve(output);
    await mkdir(outputRoot, { recursive: true });
    return runRecoveryBuilds({
      browser,
      bundleRoot,
      outputRoot,
      config,
      startStaticServer,
      closeServer,
      validateBundleFile,
    });
  }
  const appUpdateConfig = 'validation/windows/inputs/app-update.json';
  let appUpdatePresent = false;
  try {
    appUpdatePresent = (await stat(resolve(bundleRoot, appUpdateConfig))).isFile();
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  if (appUpdatePresent) {
    const configPath = await validateBundleFile(bundleRoot, appUpdateConfig);
    const config: unknown = JSON.parse(await readFile(configPath, 'utf8'));
    assert(isRecord(config), 'Invalid application-update bundle configuration');
    assert.deepEqual(
      Object.keys(config).sort(),
      [
        'schemaVersion',
        'mode',
        'buildA',
        'baseline',
        'baselineSourceSha',
        'baselineTreeSha',
        'cleanupBaseline',
        'cleanupBaselineSourceSha',
        'cleanupBaselineTreeSha',
      ].sort(),
      'Invalid application-update bundle configuration keys'
    );
    assert(config.schemaVersion === 1);
    assert(config.mode === 'application-update');
    assert(config.buildA === 'validation/windows/inputs/deployment-a');
    assert(config.baseline === 'validation/windows/prior-dist');
    assert(config.cleanupBaseline === 'validation/windows/inputs/cleanup-baseline');
    assert(
      typeof config.baselineSourceSha === 'string' &&
        /^[a-f0-9]{40}$/.test(config.baselineSourceSha)
    );
    assert(
      typeof config.baselineTreeSha === 'string' && /^[a-f0-9]{40}$/.test(config.baselineTreeSha)
    );
    assert(config.cleanupBaselineSourceSha === '6d2463937b46df629c406500bb06685ac115a98f');
    assert(config.cleanupBaselineTreeSha === '3a5c34857aa9e5a9d3dfbb7429d648004fd2fe44');
    const outputRoot = resolve(output);
    await mkdir(outputRoot, { recursive: true });
    return runAppUpdate({
      browser,
      bundleRoot,
      outputRoot,
      config: {
        buildA: config.buildA,
        baseline: config.baseline,
        baselineSourceSha: config.baselineSourceSha,
        baselineTreeSha: config.baselineTreeSha,
        cleanupBaseline: config.cleanupBaseline,
        cleanupBaselineSourceSha: config.cleanupBaselineSourceSha,
        cleanupBaselineTreeSha: config.cleanupBaselineTreeSha,
      },
      startStaticServer,
      closeServer,
      validateBundleFile,
    });
  }
  const outputRoot = resolve(output);
  await mkdir(outputRoot, { recursive: true });
  let context: BrowserContext | undefined;
  let server: Server | undefined;
  let failure: MediaProfileFailure | undefined;
  const artifacts: Artifact[] = [];
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const failedRequests: { url: string; error: string }[] = [];
  const failedResponses: { status: number; url: string }[] = [];
  const diagnostics = { pageErrors, consoleErrors, failedRequests, failedResponses };

  try {
    const smallFixture = await validateBundleFile(bundleRoot, SMALL_FIXTURE);
    const matroskaMetadataFixture = await validateBundleFile(bundleRoot, MATROSKA_METADATA_FIXTURE);
    const publicTargets = await loadPublicTargets(bundleRoot);
    const cancellationFixture = await validateBundleFile(bundleRoot, CANCELLATION_FIXTURE);
    const outputContractPath = await validateBundleFile(bundleRoot, OUTPUT_CONTRACT);
    const outputContract: unknown = JSON.parse(await readFile(outputContractPath, 'utf8'));
    assertOutputContractConfig(outputContract);
    assert.equal(outputContract.schemaVersion, 1, 'Unsupported output contract schema');
    assert(Array.isArray(outputContract.cases) && outputContract.cases.length > 0);
    const contractFixtures = new Map<string, string>();
    for (const contract of outputContract.cases) {
      assert.equal(typeof contract.id, 'string');
      assert(['gif', 'webp'].includes(contract.format));
      contractFixtures.set(contract.id, await validateBundleFile(bundleRoot, contract.fixture));
    }
    const fixtureFor = (contract: OutputContractCase) => {
      const fixture = contractFixtures.get(contract.id);
      assert(fixture, `Missing bundled fixture for ${contract.id}`);
      return fixture;
    };
    const started = await startStaticServer(bundleRoot);
    server = started.server;
    context = await browser.newContext({
      acceptDownloads: true,
      colorScheme: 'light',
      locale: 'en-US',
      viewport: { width: 1280, height: 800 },
    });
    const page = await context.newPage();
    page.on('pageerror', (error) => pageErrors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push(message.text());
    });
    page.on('requestfailed', (request) => {
      const requestUrl = new URL(request.url());
      const error = request.failure()?.errorText ?? 'unknown';
      if (requestUrl.protocol === 'blob:' && error === 'net::ERR_ABORTED') return;
      failedRequests.push({
        url: requestUrl.pathname,
        error,
      });
    });
    page.on('response', (response) => {
      if (response.status() >= 400) {
        failedResponses.push({
          status: response.status(),
          url: new URL(response.url()).pathname,
        });
      }
    });

    const appLoad = await loadApplication(page, started.url);
    const environment = await observeEnvironment(page, browser);
    assert.equal(
      appLoad.crossOriginIsolated,
      true,
      'COOP/COEP did not produce a cross-origin-isolated app'
    );

    const checks: object[] = [{ id: 'app-load', status: 'passed', ...appLoad }];
    checks.push(
      await exerciseOfflineRecovery(
        browser,
        started.url,
        outputRoot,
        started.setDistribution,
        bundleRoot,
        smallFixture,
        cancellationFixture
      )
    );
    for (const file of ['offline-app-recovery.png', 'offline-static-recovery.png']) {
      const bytes = await readFile(join(outputRoot, file));
      artifacts.push({ kind: 'screenshot', file, bytes: bytes.byteLength, sha256: sha256(bytes) });
    }
    const budgetFixture = makeMp4BudgetFixture(await readFile(smallFixture));
    const documentIdentity = await page.evaluate(() => performance.timeOrigin);
    const rejectedAt = performance.now();
    await page.locator('[data-testid="file-input"]').setInputFiles({
      name: 'sample-budget.mp4',
      mimeType: 'video/mp4',
      buffer: budgetFixture.bytes,
    });
    const metadataError = await waitForMp4SampleBudgetError(page);
    const selectDifferent = page.locator(
      '[data-testid="error-select-different-button"], [data-testid="error-select-different-fallback-button"]'
    );
    assert.equal(await selectDifferent.isEnabled(), true);
    const rejectionMs = performance.now() - rejectedAt;
    assert(
      rejectionMs < 10_000,
      'Over-budget metadata did not settle within the bounded observation'
    );
    await recordScreenshot(page, outputRoot, 'mp4-sample-budget-error.png', artifacts);
    await selectDifferent.click();
    await page.locator('[data-testid="choose-file-button"]').waitFor({ state: 'visible' });
    const recoveredGif = await convertSmallFixture(
      page,
      started.url,
      smallFixture,
      'gif',
      outputRoot,
      artifacts,
      true
    );
    assert.equal(
      await page.evaluate(() => performance.timeOrigin),
      documentIdentity,
      'Recovery must use the same application document'
    );
    assert.equal(await metadataError.isVisible(), false);
    checks.push({
      id: 'mp4-sample-budget-recovery',
      status: 'passed',
      fixtureBytes: budgetFixture.bytes.length,
      fixtureSha256: sha256(budgetFixture.bytes),
      originalCount: budgetFixture.originalCount,
      declaredCount: budgetFixture.declaredCount,
      rejectionMs,
      sameDocument: true,
      subsequentGifDownload: recoveredGif.status,
      accounting:
        'Logical-count rejection before size-table expansion; browser heap/RSS not measured',
    });
    checks.push(recoveredGif);
    await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' });
    await loadApplication(page, started.url);
    await selectFixture(page, matroskaMetadataFixture);
    await chooseOption(page, 'format', 'gif');
    await chooseOption(page, 'quality', 'low');
    await chooseOption(page, 'scale', '0.5');
    await page.locator('[data-testid="convert-button"]').click();
    await proceedIfPrompted(page);
    await waitForConversionOutcome(page, CONVERSION_TIMEOUT_MS);
    await page
      .locator('[data-testid="result-image"]')
      .waitFor({ state: 'visible', timeout: 30_000 });
    const matroskaDownload = page.waitForEvent('download', { timeout: 30_000 });
    await page.locator('[data-testid="download-result-button"]').click();
    const matroskaOutput = await readDownload(await matroskaDownload);
    validateOutput(matroskaOutput, 'gif', 48, 32);
    await recordScreenshot(page, outputRoot, 'matroska-metadata-result.png', artifacts);
    const matroskaInput = await readFile(matroskaMetadataFixture);
    const matroskaCheck = {
      id: 'matroska-metadata-skip',
      status: 'passed',
      fixtureBytes: matroskaInput.byteLength,
      fixtureSha256: sha256(matroskaInput),
      outputBytes: matroskaOutput.byteLength,
      outputSha256: sha256(matroskaOutput),
      videoSelected: true,
      gifDownload: true,
    };
    const matroskaCheckFile = 'matroska-metadata-check.json';
    const matroskaCheckBytes = Buffer.from(`${JSON.stringify(matroskaCheck, null, 2)}\n`);
    await writeFile(join(outputRoot, matroskaCheckFile), matroskaCheckBytes);
    artifacts.push({
      kind: 'check',
      file: matroskaCheckFile,
      bytes: matroskaCheckBytes.byteLength,
      sha256: sha256(matroskaCheckBytes),
    });
    checks.push(matroskaCheck);
    checks.push(
      await convertSmallFixture(page, started.url, smallFixture, 'webp', outputRoot, artifacts)
    );
    checks.push(
      await exerciseCancellation(page, started.url, cancellationFixture, outputRoot, artifacts)
    );
    checks.push(
      await exerciseUiDisclosures(page, started.url, smallFixture, outputRoot, artifacts)
    );
    for (const contract of outputContract.cases) {
      const check = await convertOutputContract(
        page,
        started.url,
        fixtureFor(contract),
        contract,
        outputContract.markers,
        outputRoot,
        artifacts
      );
      checks.push(check);
      if (contract.id === 'short-tail-gif') {
        const playback = await collectGifPlayback({
          context,
          gifBytes: await readFile(join(outputRoot, check.output.file)),
          outputRoot,
          artifacts,
          label: 'short-tail-live-playback',
        });
        const bundle: unknown = JSON.parse(await readFile(join(bundleRoot, 'bundle.json'), 'utf8'));
        assert(isRecord(bundle) && (bundle.browser === 'chrome' || bundle.browser === 'msedge'));
        assertGifPlayback(playback, { expectedCycleMs: 120, expectedBrowser: bundle.browser });
        checks.push({ id: 'gif-ordinary-image-playback', status: 'passed', observation: playback });
      }
    }

    // A separate page keeps this controlled preflight pressure observation out
    // of the normal corpus and preserves the real application option round-trip.
    const pressurePage = await context.newPage();
    try {
      await pressurePage.addInitScript(() => {
        Object.defineProperty(performance, 'memory', {
          configurable: true,
          value: {
            usedJSHeapSize: 8 * 1024 * 1024,
            totalJSHeapSize: 16 * 1024 * 1024,
            jsHeapSizeLimit: 16 * 1024 * 1024,
          },
        });
        const probe: PressureProbe = (globalThis.__wmcPressureProbe = {
          nativeDecoded: 0,
          submittedWebp: 0,
          terminal: null,
          startRatios: [],
          reset() {
            this.nativeDecoded = 0;
            this.submittedWebp = 0;
            this.terminal = null;
            this.startRatios = [];
          },
        });
        const NativeDecoder = VideoDecoder;
        globalThis.VideoDecoder = class ObservedDecoder extends NativeDecoder {
          constructor(config: VideoDecoderInit) {
            super({
              ...config,
              output(frame) {
                probe.nativeDecoded++;
                config.output(frame);
              },
            });
          }
        };
        const NativeWorker = Worker;
        globalThis.Worker = class ObservedWorker extends NativeWorker {
          constructor(scriptURL: string | URL, options?: WorkerOptions) {
            super(scriptURL, options);
            this.addEventListener('message', ({ data }) => {
              if (data?.type === 'progress' && data.percent === 100) {
                probe.terminal = {
                  decodedFrames: data.decodedFrames,
                  selectedFrames: data.selectedFrames,
                  encodedFrames: data.encodedFrames,
                  emittedFrames: data.emittedFrames,
                };
              }
            });
          }
          override postMessage(
            message: unknown,
            options?: StructuredSerializeOptions | Transferable[]
          ) {
            if (
              message &&
              typeof message === 'object' &&
              'type' in message &&
              message.type === 'start'
            ) {
              if (
                !('options' in message) ||
                !message.options ||
                typeof message.options !== 'object' ||
                !('memoryPressureCadenceRatio' in message.options) ||
                typeof message.options.memoryPressureCadenceRatio !== 'number'
              )
                throw new Error('Start message omitted memory pressure cadence ratio');
              probe.startRatios.push(message.options.memoryPressureCadenceRatio);
            } else if (
              message &&
              typeof message === 'object' &&
              'rgbaData' in message &&
              message.rgbaData instanceof Uint8Array
            ) {
              probe.submittedWebp++;
            }
            if (Array.isArray(options)) return super.postMessage(message, options);
            return super.postMessage(message, options);
          }
        };
      });
      for (const format of ['gif', 'webp']) {
        const contract: OutputContractCase | undefined = outputContract.cases.find(
          (candidate) => candidate.id === `pressure-21fps-${format}`
        );
        assert(contract, 'Missing pressure cadence output contract');
        const check = await convertOutputContract(
          pressurePage,
          started.url,
          fixtureFor(contract),
          {
            ...contract,
            id: `critical-${contract.id}`,
            expected: {
              ...contract.expected,
              ...outputContract.pressureExpectations[format],
            },
          },
          outputContract.markers,
          outputRoot,
          artifacts
        );
        const counts = await pressurePage.evaluate(() => {
          const { reset: _reset, ...observation } = globalThis.__wmcPressureProbe;
          return observation;
        });
        if (format === 'gif') {
          assert.equal(counts.terminal?.decodedFrames, 21);
          assert.equal(counts.terminal?.selectedFrames, 15);
          assert.equal(counts.startRatios.length, 1);
          const ratio = counts.startRatios[0];
          assert(ratio !== undefined && Math.abs(ratio - 1.4) < 0.000001);
        } else {
          assert.equal(counts.nativeDecoded, 21);
          assert.equal(counts.submittedWebp, 15);
        }
        checks.push({
          ...check,
          admission: {
            ...counts,
            route: format === 'gif' ? 'gif-worker' : 'webp-parallel-canvas',
            boundary:
              format === 'gif'
                ? 'production Worker terminal progress'
                : 'native decoder output and submitted encoder tasks',
            controlledPreflight: { usedMB: 8, totalMB: 16, limitMB: 16 },
          },
        });
      }
    } finally {
      await pressurePage.close();
    }

    const serialPage = await context.newPage();
    try {
      await serialPage.addInitScript(() => {
        globalThis.__wmcWorkerConstructionAttempts = 0;
        Object.defineProperty(globalThis, 'Worker', {
          configurable: true,
          value: class UnavailableWorker {
            constructor() {
              globalThis.__wmcWorkerConstructionAttempts++;
              throw new DOMException('Force serial Canvas contract', 'NotSupportedError');
            }
          },
        });
      });
      const contract = outputContract.cases.find(
        (candidate) => candidate.id === 'integer-vfr-webp'
      );
      assert(contract, 'Missing integer-ratio VFR WebP contract');
      const serial = await convertOutputContract(
        serialPage,
        started.url,
        fixtureFor(contract),
        { ...contract, id: 'integer-vfr-serial-webp' },
        outputContract.markers,
        outputRoot,
        artifacts
      );
      const routeProbe = await serialPage.evaluate(() => ({
        workerAttempts: globalThis.__wmcWorkerConstructionAttempts,
        nativeWebpAvailable: typeof OffscreenCanvas.prototype.convertToBlob === 'function',
      }));
      assert(
        routeProbe.workerAttempts > 0 && routeProbe.nativeWebpAvailable,
        'Serial Canvas check did not reject its pool while preserving native WebP'
      );
      checks.push({ ...serial, routeProbe });
    } finally {
      await serialPage.close();
    }

    // Exercise the production WASM bundle under the deployed CSP, preserving
    // Canvas pixel-copy support while disabling the two preferred encoders.
    const wasmContract = outputContract.cases.find((contract) => contract.id === 'vfr-par-webp');
    assert(wasmContract, 'Missing WASM fallback output contract');
    await page.addInitScript(() => {
      globalThis.__wmcWorkerConstructionAttempts = 0;
      Object.defineProperty(OffscreenCanvas.prototype, 'convertToBlob', {
        configurable: true,
        value: undefined,
      });
      Object.defineProperty(globalThis, 'Worker', {
        configurable: true,
        value: class UnavailableWorker {
          constructor() {
            globalThis.__wmcWorkerConstructionAttempts++;
            throw new DOMException('Forced Worker bootstrap failure', 'NotSupportedError');
          }
        },
      });
    });
    const wasmCheck = await convertOutputContract(
      page,
      started.url,
      fixtureFor(wasmContract),
      { ...wasmContract, id: 'vfr-par-wasm-webp' },
      outputContract.markers,
      outputRoot,
      artifacts
    );
    const fallback = await page.evaluate(() => ({
      workerAttempts: globalThis.__wmcWorkerConstructionAttempts,
      nativeWebpAvailable: typeof OffscreenCanvas.prototype.convertToBlob === 'function',
    }));
    assert.equal(
      fallback.workerAttempts,
      0,
      'Rejected native WebP capability must select WASM before creating a Worker pool'
    );
    assert.equal(fallback.nativeWebpAvailable, false);
    checks.push({ ...wasmCheck, fallback });
    const integerWasmContract = outputContract.cases.find(
      (contract) => contract.id === 'integer-vfr-webp'
    );
    assert(integerWasmContract, 'Missing integer-ratio WASM contract');
    checks.push(
      await convertOutputContract(
        page,
        started.url,
        fixtureFor(integerWasmContract),
        { ...integerWasmContract, id: 'integer-vfr-wasm-webp' },
        outputContract.markers,
        outputRoot,
        artifacts
      )
    );
    checks.push(await exerciseLongLocaleResult(page, outputRoot, artifacts));
    checks.push(
      await exerciseBrowserZoom(
        browser,
        page,
        bundleRoot,
        started.url,
        smallFixture,
        outputRoot,
        artifacts
      )
    );

    for (const [targetIndex, target] of publicTargets.entries()) {
      checks.push(
        await exercisePublicTarget(
          browser,
          target,
          targetIndex,
          smallFixture,
          cancellationFixture,
          outputRoot,
          artifacts
        )
      );
    }

    await assertMediaNetworkDiagnostics(outputRoot, diagnostics);

    return {
      profile: PROFILE_ID,
      status: 'passed',
      checks,
      observations: {
        environment,
        consoleErrors,
        failedRequests,
        scope: 'functional-and-visual-smoke',
        publicTargets:
          publicTargets.length > 0 ? publicTargets.map((target) => target.url) : 'not-run',
        nativeDialogs: 'not-tested',
        explorerIntegration: 'not-tested',
        gpuPerformance: 'not-measured',
      },
      artifacts,
    };
  } catch (error) {
    failure = { error };
    throw error;
  } finally {
    await finishMediaProfile({ context, server, outputRoot, diagnostics, failure });
  }
}
