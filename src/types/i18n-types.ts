// SPDX-License-Identifier: MIT
// Copyright (c) 2025-2026 PiesP

/**
 * i18n Type Definitions
 *
 * Type-safe translation system for wasm-motion-converter.
 * Uses flat keys (section.component.element) for consistency.
 */

import { SUPPORTED_LOCALES } from '@piesp/browser-core/locale';
import type {
  Locale as CoreLocale,
  LocaleInfo as CoreLocaleInfo,
} from '@piesp/browser-core/locale';

/** Ordered languages shipped by this app. Core may support additional languages. */
export const APP_LOCALE_CODES = [
  'en',
  'ko',
  'ja',
  'zh-CN',
  'es',
  'ar',
] as const satisfies readonly CoreLocale[];
export type Locale = (typeof APP_LOCALE_CODES)[number];

/** Exact membership is required for saved settings; region matching is browser detection only. */
export function isAppLocale(value: unknown): value is Locale {
  return typeof value === 'string' && APP_LOCALE_CODES.some((code) => code === value);
}

/** User-facing language setting — includes 'auto' for browser detection. */
export type SettingLocale = 'auto' | Locale;

/** Shared metadata plus the app's English label and narrowed code. */
export type LocaleInfo = Omit<CoreLocaleInfo, 'code'> & {
  readonly code: Locale;
  readonly englishName: string;
};

const ENGLISH_NAMES = {
  en: 'English',
  ko: 'Korean',
  ja: 'Japanese',
  'zh-CN': 'Chinese (Simplified)',
  es: 'Spanish',
  ar: 'Arabic',
} satisfies Record<Locale, string>;

/** App order and English labels; native names and direction come from core. */
export const LOCALES: readonly LocaleInfo[] = APP_LOCALE_CODES.map((code) => {
  const info = SUPPORTED_LOCALES.find((locale) => locale.code === code);
  if (!info) throw new Error(`Missing core locale metadata: ${code}`);
  return { ...info, code, englishName: ENGLISH_NAMES[code] };
});

/** Default locale */
export const DEFAULT_LOCALE: Locale = 'en';

// Automatic detection has a translated label, not a native language name.
export const ALL_LOCALE_OPTIONS: readonly ({ code: 'auto' } | LocaleInfo)[] = [
  { code: 'auto' },
  ...LOCALES,
];

/** Translation namespace keys */
export interface TranslationKeys {
  'clip.find': string;
  'clip.suggest': string;
  'clip.stop': string;
  'clip.apply': string;
  'clip.dismiss': string;
  'clip.searched': string;
  'clip.loop': string;
  'clip.noLoop': string;
  'clip.rate': string;
  'clip.partial': string;
  'clip.none': string;
  'clip.failed': string;

  // App-level
  'app.title': string;
  'app.subtitle': string;
  'app.skipToMain': string;
  'app.navigation': string;
  'app.error.title': string;
  'app.error.description': string;
  'app.error.details': string;
  'app.error.retry': string;
  'app.error.reload': string;
  'update.available': string;
  'update.clearResults': string;
  'update.unavailable': string;
  'update.wait': string;
  'update.download': string;

  // Header / Footer
  'header.exportLogs': string;
  'header.exportLogsTooltip': string;
  'footer.buildDate': string;
  'footer.viewLicenses': string;
  'footer.openIssue': string;
  'footer.licenseAttribution': string;
  'footer.linkGitHub': string;
  'footer.questions': string;

  // Dropzone
  'dropzone.dropHere': string;
  'dropzone.chooseVideo': string;
  'dropzone.selectFile': string;
  'dropzone.selectedVideo': string;
  'dropzone.cancelConversion': string;
  'dropzone.cancelAnalysis': string;
  'dropzone.cancel': string;
  'dropzone.preview': string;
  'dropzone.previewUnavailable': string;
  'dropzone.retryPreview': string;
  'dropzone.processing': string;
  'dropzone.changeFile': string;
  'dropzone.formats': string;

  // Metadata
  'metadata.title': string;
  'metadata.file': string;
  'metadata.resolution': string;
  'metadata.duration': string;
  'metadata.fps': string;
  'metadata.codec': string;
  'metadata.size': string;
  'metadata.bitrate': string;
  'metadata.unavailable': string;

  'capacity.halfGif': string;
  'capacity.frames': string;
  'capacity.memory': string;
  'capacity.gif': string;
  'capacity.output': string;
  'error.singleWebpTask': string;

  // Settings Panel
  'settings.heading': string;
  'settings.persistenceFuture': string;
  'settings.persistenceUnavailable': string;
  'settings.selectVideo': string;
  'settings.convert': string;
  'settings.convertAgain': string;
  'settings.stopConversion': string;
  'settings.tooltip.quality': string;
  'settings.tooltip.scale': string;
  'settings.tooltip.format': string;
  'settings.section.inputRange': string;
  'settings.section.outputSettings': string;
  'settings.section.performance': string;
  'settings.sharing.apply': string;
  'settings.sharing.applied': string;
  'settings.sharing.description': string;
  'settings.sharing.sizeHint': string;
  'settings.sharing.title': string;

  // Playback count
  'playback.title': string;
  'playback.forever': string;
  'playback.once': string;
  'playback.custom': string;
  'playback.customLabel': string;
  'playback.tooltip': string;
  'playback.invalid': string;
  'result.replay': string;

  // Format Selector
  'format.title': string;
  'format.gif': string;
  'format.gifDesc': string;
  'format.webp': string;
  'format.webpDesc': string;

  // Quality Selector
  'quality.title': string;
  'quality.low': string;
  'quality.lowDesc': string;
  'quality.medium': string;
  'quality.mediumDesc': string;
  'quality.high': string;
  'quality.highDesc': string;

  // Scale Selector
  'scale.title': string;

  // Frame rate
  'fps.auto': string;
  'fps.estimatedFrames': string;
  'fps.help': string;
  'fps.label': string;
  'fps.matchSource': string;
  'fps.source': string;
  'fps.target': string;
  'fps.unknown': string;
  'fps.value': string;

  // Smart Frame Skip
  'frameSkip.title': string;
  'frameSkip.off': string;
  'frameSkip.offDesc': string;
  'frameSkip.low': string;
  'frameSkip.lowDesc': string;
  'frameSkip.medium': string;
  'frameSkip.mediumDesc': string;
  'frameSkip.high': string;
  'frameSkip.highDesc': string;
  'frameSkip.adaptive': string;
  'frameSkip.adaptiveDesc': string;
  'frameSkip.tooltip': string;

  // Trim
  'trim.endNextFrame': string;
  'trim.endPreviousFrame': string;
  'trim.findingFrame': string;
  'trim.frameSteppingUnavailable': string;
  'trim.full': string;
  'trim.first5s': string;
  'trim.last5s': string;
  'trim.first15s': string;
  'trim.last15s': string;
  'trim.first30s': string;
  'trim.last30s': string;
  'trim.firstHalf': string;
  'trim.noAdjacentFrame': string;
  'trim.previewCandidate': string;
  'trim.previewJoin': string;
  'trim.repeatSelection': string;
  'trim.secondHalf': string;
  'trim.invalidEnd': string;
  'trim.invalidStart': string;
  'trim.morePresets': string;
  'trim.previewSelection': string;
  'trim.quickSelect': string;
  'trim.range': string;
  'trim.sourcePreviewHelp': string;
  'trim.start': string;
  'trim.end': string;
  'trim.reset': string;
  'trim.startNextFrame': string;
  'trim.startPreviousFrame': string;
  'trim.stopPreview': string;
  'trim.timeline': string;
  'trim.tooShort': string;
  'trim.startLabel': string;
  'trim.endLabel': string;
  'trim.summary': string;

  // Progress
  'progress.demux': string;
  'progress.decode': string;
  'progress.encode': string;
  'progress.final': string;
  'progress.demuxing': string;
  'progress.decoding': string;
  'progress.encoding': string;
  'progress.assembling': string;
  'progress.analyzing': string;
  'progress.readingMetadata': string;
  'progress.details': string;
  'progress.preparing': string;
  'progress.finalizing': string;
  'progress.converting': string;
  'progress.cancelling': string;
  'progress.frameCounter': string;
  'progress.frameCounterOutput': string;
  'progress.eta': string;
  'progress.calculating': string;
  'progress.initialElapsed': string;
  'progress.statusFrame': string;
  'progress.statusFrameFps': string;

  // Result
  'result.download': string;
  'result.originalSize': string;
  'result.outputSize': string;
  'result.resolution': string;
  'result.format': string;
  'result.quality': string;
  'result.scale': string;
  'result.convertedAnimation': string;
  'result.downloadFile': string;
  'result.downloadButton': string;
  'result.compressionSmaller': string;
  'result.compressionLarger': string;
  'result.previewFailed': string;
  'result.showPreview': string;
  'result.hidePreview': string;
  'result.previewHidden': string;
  'result.previewSize': string;
  'result.actualSize': string;
  'result.fitToArea': string;
  'result.previewScale': string;
  'result.details': string;
  'result.heading': string;
  'result.aria.previewAlt': string;
  'result.aria.sectionLabel': string;

  'tabGif.mode': string;
  'tabGif.ready': string;
  'tabGif.partial': string;
  'tabGif.preparing': string;
  'tabGif.requested': string;
  'tabGif.retiring': string;
  'tabGif.save': string;
  'tabGif.retry': string;
  'tabGif.delete': string;
  'tabGif.confirm': string;
  'tabGif.keep': string;
  'tabGif.failed': string;
  'tabGif.prepare': string;

  // Errors
  'error.format': string;
  'error.codec': string;
  'error.codecSuggestion': string;
  'error.timeout': string;
  'error.memory': string;
  'error.outputSize': string;
  'error.gifOutputSize': string;
  'error.outputFrames': string;
  'error.inputPackets': string;
  'error.resolution': string;
  'error.storage': string;
  'error.storageQuota': string;
  'error.storageLoad': string;
  'error.unknown': string;
  'error.conversionFailed': string;
  'error.dismiss': string;
  'error.retry': string;
  'error.selectDifferent': string;
  'error.selectDifferentFallback': string;
  'error.technicalDetails': string;
  'error.suggestion': string;

  // Validation
  'validation.fileTooLarge': string;
  'validation.unsupportedFormat': string;
  'validation.unsupportedMimeType': string;
  'validation.invalidDuration': string;
  'validation.extractDurationFailed': string;
  'validation.noValidation': string;
  'validation.noValidationDetail': string;

  // Memory Warning
  'memory.title': string;
  'memory.titleActive': string;
  'memory.description': string;
  'memory.descriptionActive': string;
  'memory.cancelRetry': string;
  'memory.reduceStart': string;
  'memory.reduceSettingsHint': string;
  'memory.cancel': string;
  'memory.dismiss': string;
  'memory.recommendation': string;

  // License Attribution
  'license.processingNote': string;

  // Confirmation Modal
  'modal.title': string;
  'modal.cancel': string;
  'modal.confirm': string;

  // Environment Warning
  'env.available': string;
  'env.unavailable': string;
  'env.logCapabilities': string;
  'env.showDetails': string;
  'env.hideDetails': string;
  'env.notSupported': string;
  'env.webCodecsUnavailable': string;
  'env.webAssemblyUnavailable': string;
  'env.detected': string;
  'env.localDevHint': string;
  'env.deployedHint': string;

  // Offline
  'offline.message': string;

  // Language Switcher
  'lang.select': string;
  'lang.auto': string;

  // Option Selector
  'option.aria.tooltipInfo': string;

  // Conversion Progress
  'conversionProgress.aria.label': string;
}

/** Type-safe translation accessor */
export type TFunction = <K extends keyof TranslationKeys>(
  key: K,
  params?: Record<string, string | number>
) => TranslationKeys[K];

/** Individual translation key */
export type TranslationKey = keyof TranslationKeys;

/** Complete translation set */
export type Translations = { [K in keyof TranslationKeys]: TranslationKeys[K] };
