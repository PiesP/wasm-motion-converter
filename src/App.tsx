// SPDX-License-Identifier: MIT
// Copyright (c) 2025-2026 PiesP

import AppErrorFallback from '@components/AppErrorFallback';
import AppUpdateNotice from '@components/AppUpdateNotice';
import ClipAnalysis from '@components/ClipAnalysis';
import ConfirmationModal from '@components/ConfirmationModal';
import ExportLogsButton from '@components/ExportLogsButton';
import FileDropzone from '@components/FileDropzone';
import LanguageSelector from '@components/LanguageSelector';
import LicenseAttribution from '@components/LicenseAttribution';
import MemoryWarning from '@components/MemoryWarning';
import ResultSection from '@components/ResultSection';
import SettingsPanel from '@components/SettingsPanel';
import StatusAlerts from '@components/StatusAlerts';
import TabGifResult from '@components/TabGifResult';
import VideoMetadataDisplay from '@components/VideoMetadataDisplay';
import { reducedScale } from '@hooks/conversion-handlers/conversion-planning';
import { useClipAnalysis } from '@hooks/use-clip-analysis';
import { useConversionHandlers } from '@hooks/use-conversion-handlers';
import { useLocale } from '@hooks/use-locale';
import { useNetworkState } from '@hooks/use-network-state';
import { useTabGifResult } from '@hooks/use-tab-gif-result';
import { debounce } from '@piesp/browser-core/async';
import { getErrorMessage } from '@piesp/browser-core/error';
import { dismissConfirmation } from '@stores/confirmation-store';
import {
  conversionSettings,
  conversionSettingsPersistenceStatus,
  saveConversionSettings,
  setConversionSettings,
} from '@stores/conversion-settings-store';
import {
  appState,
  conversionProgress,
  conversionResults,
  conversionOutputSizeWarning,
  conversionStatusMessage,
  environmentSupported,
  errorContext,
  errorMessage,
  inputFile,
  outputFrames,
  setConversionResults,
  setEnvironmentSupported,
  videoMetadata,
  setVideoPreviewUrl,
  videoPreviewUrl,
} from '@stores/conversion-store';
import type { AppState } from '@t/app-types';
import type { ProgressPhase } from '@t/conversion-types';
import type { TFunction, TranslationKey } from '@t/i18n-types';
import { focusElementUnlessUserIsEditing } from '@utils/dom-utils';
import { assessEnvironmentCapabilities } from '@utils/environment-capabilities';
import { formatBytes } from '@utils/format-utils';
import { withManualFps } from '@utils/frame-rate';
import { logger } from '@utils/logger';
import { isMemoryCritical } from '@utils/memory-monitor';
import {
  type Component,
  createEffect,
  createMemo,
  createSignal,
  ErrorBoundary,
  onCleanup,
  onMount,
  Show,
} from 'solid-js';

import { clearAssetFailure } from '@/asset-recovery';

import './index.css';

// Lazy import for test helpers (dev only). Keep the promise so App.onMount can
// attach after the separate module chunk finishes loading.
const attachTestHelpersPromise = import.meta.env.DEV
  ? import('./test-helpers').then((mod) => mod.attachTestHelpers).catch(() => null)
  : null;

const SETTINGS_DEBOUNCE_MS = 500;

const APP_STATE_LABEL_KEYS = {
  idle: 'settings.selectVideo',
  analyzing: 'progress.analyzing',
  converting: 'progress.converting',
  cancelling: 'progress.cancelling',
  done: 'result.convertedAnimation',
  error: 'error.conversionFailed',
} as const satisfies Record<AppState, TranslationKey>;

export function getAppStateAnnouncement(state: AppState, t: TFunction): string {
  return t(APP_STATE_LABEL_KEYS[state]);
}

const App: Component = () => {
  let disposed = false;
  let appStateLiveRegion: HTMLDivElement | undefined;
  const { t, locale } = useLocale();
  const tabGif = useTabGifResult(t);
  const tabGifSelected = () => tabGif.enabled() && conversionSettings().format === 'gif';
  const tabGifOccupied = () => tabGifSelected() && Boolean(tabGif.job());
  const [conversionStartTime, setConversionStartTime] = createSignal(0);
  const [estimatedSecondsRemaining, setEstimatedSecondsRemaining] = createSignal<number | null>(
    null
  );
  const [memoryWarning, setMemoryWarning] = createSignal(false);
  const [preferResultPreviewHidden, setPreferResultPreviewHidden] = createSignal(false);
  const [cancellingAnalysis, setCancellingAnalysis] = createSignal(false);
  let prepareTrimSubmission: (() => boolean) | undefined;
  const [playCountValid, setPlayCountValid] = createSignal(true);

  const registerTrimSubmission = (prepare: () => boolean): (() => void) => {
    prepareTrimSubmission = prepare;
    return () => {
      if (prepareTrimSubmission === prepare) prepareTrimSubmission = undefined;
    };
  };
  const prepareOutputSettings = (): boolean => {
    if (!playCountValid()) {
      focusElementUnlessUserIsEditing('[data-testid="custom-playback-count"]');
      return false;
    }
    return prepareTrimSubmission?.() ?? true;
  };

  const [memoryUsageText, setMemoryUsageText] = createSignal<string | null>(null);

  const [conversionPhase, setConversionPhase] = createSignal<ProgressPhase>('demuxing');

  const {
    handleFileSelected,
    handleConvert,
    handleReset,
    handleCancelConversion,
    handleCancelAnalysis,
    handleRetry,
    handleDismissError,
  } = useConversionHandlers({
    setConversionStartTime,
    setEstimatedSecondsRemaining,
    setMemoryWarning,
    setMemoryUsageText,
    setConversionPhase,
    getTabGifConverter: () => (tabGifSelected() ? tabGif.convert : undefined),
    t,
  });

  const cancelAnalysis = () => {
    setCancellingAnalysis(true);
    handleCancelAnalysis();
  };
  const cancelConversion = () => {
    setCancellingAnalysis(false);
    handleCancelConversion();
  };

  const isAnalysisOperation = createMemo(
    () => appState() === 'analyzing' || (appState() === 'cancelling' && cancellingAnalysis())
  );
  const isConversionActive = createMemo(
    () => appState() === 'converting' || (appState() === 'cancelling' && !cancellingAnalysis())
  );

  useNetworkState();

  onMount(() => {
    setEnvironmentSupported(assessEnvironmentCapabilities().isSupported);

    // Attach test helpers in dev mode (AI-driven browser testing)
    if (attachTestHelpersPromise) {
      void attachTestHelpersPromise.then((attachTestHelpers) => {
        if (!attachTestHelpers || disposed) return;
        attachTestHelpers();
        logger.debug('general', 'Test helpers attached via App onMount');
      });
    }
  });

  // Keep the last conversion telemetry visible while cancellation tears down.
  createEffect(() => {
    if (!isConversionActive()) {
      setMemoryUsageText(null);
    }
  });

  const debouncedSaveSettings = debounce(saveConversionSettings, SETTINGS_DEBOUNCE_MS);

  onCleanup(() => {
    disposed = true;
    clearAssetFailure();
    setVideoPreviewUrl(null);
    // Persist the final change even when the app unmounts inside the debounce window.
    debouncedSaveSettings.flush();
    dismissConfirmation();
  });

  createEffect(() => {
    debouncedSaveSettings(conversionSettings());
  });

  // Expose app state to DOM for automated testing
  onMount(() => {
    const el = document.createElement('div');
    el.id = 'app-state';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    el.style.cssText =
      'position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0';
    document.body.appendChild(el);
    appStateLiveRegion = el;

    onCleanup(() => {
      el.remove();
      if (appStateLiveRegion === el) appStateLiveRegion = undefined;
    });
  });

  createEffect(() => {
    const el = appStateLiveRegion;
    if (!el) return;
    // Only announce state transitions, not per-frame progress updates.
    // Per-frame announcements would flood the screen reader with noise.
    el.textContent = getAppStateAnnouncement(appState(), t);
  });

  const dropzoneState = createMemo(() => {
    const state = appState();
    if (state === 'converting' || (state === 'cancelling' && !isAnalysisOperation())) {
      const isCancelling = state === 'cancelling';
      return {
        mode: isCancelling ? ('cancelling' as const) : ('converting' as const),
        label: t(isCancelling ? 'progress.cancelling' : 'progress.converting'),
        busy: true,
        showElapsedTime: true,
        startTime: conversionStartTime(),
      };
    }
    if (isAnalysisOperation()) {
      const isCancelling = state === 'cancelling';
      return {
        mode: isCancelling ? ('analysis-cancelling' as const) : ('analyzing' as const),
        label: t(isCancelling ? 'progress.cancelling' : 'progress.analyzing'),
        busy: true,
        showElapsedTime: undefined,
        startTime: undefined,
      };
    }
    return null;
  });

  const isBusy = createMemo(
    () => appState() === 'analyzing' || appState() === 'converting' || appState() === 'cancelling'
  );

  const clipAnalysis = useClipAnalysis(
    isBusy,
    () => prepareTrimSubmission?.() ?? true,
    tabGifSelected
  );
  const startConversion = () =>
    clipAnalysis.beforeConversion(() => {
      void handleConvert().catch((error) =>
        logger.error('general', 'Conversion failed', { error: getErrorMessage(error) })
      );
    });
  // Metadata summary for dropzone card: "1920×1080 · 0:12 · 30fps · 18.4 MB"
  const metadataSummary = createMemo(() => {
    const meta = videoMetadata();
    const file = inputFile();
    if (!meta || !file) return '';
    const parts: string[] = [];
    if (meta.width && meta.height) parts.push(`${meta.width}×${meta.height}`);
    if (meta.duration) {
      const mins = Math.floor(meta.duration / 60);
      const secs = Math.floor(meta.duration % 60);
      parts.push(`${mins}:${secs.toString().padStart(2, '0')}`);
    }
    if (meta.framerate) parts.push(`${meta.framerate}fps`);
    parts.push(formatBytes(file.size, locale()));
    return parts.join(' · ');
  });

  const applyReducedSettings = (): void => {
    const settings = conversionSettings();
    setConversionSettings({
      ...settings,
      quality: 'low',
      scale: reducedScale(settings.scale, videoMetadata()),
    });
  };

  const handleReduceSettings = (): void => {
    if (!prepareOutputSettings()) return;
    applyReducedSettings();

    if (memoryWarning() && appState() !== 'converting') {
      setMemoryWarning(false);
      startConversion();
    }
  };

  const handleDismissMemoryWarning = (): void => {
    setMemoryWarning(false);
  };

  const handleConvertWithMemoryCheck = (): void => {
    if (!prepareOutputSettings()) return;
    if (isMemoryCritical()) {
      setMemoryWarning(true);
      return;
    }

    startConversion();
  };

  const clearResultsForReload = (): void => {
    if (isBusy()) return;
    if (tabGif.job()) tabGif.confirmDelete();
    else setConversionResults([]);
  };

  const retryWithCurrentTrim = (): void => {
    if (!tabGifOccupied() && prepareOutputSettings()) clipAnalysis.beforeConversion(handleRetry);
  };

  const selectNewFile = (): void => {
    handleReset();
    focusElementUnlessUserIsEditing('[data-testid="choose-file-button"]');
  };

  const cancelForRecovery = (): void => {
    if (appState() === 'analyzing') cancelAnalysis();
    else if (appState() === 'converting') cancelConversion();
  };

  return (
    <div class="flex min-h-screen flex-col bg-bg-base transition-colors" data-testid="app">
      <a
        class="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-50 focus:rounded-md focus:bg-brand focus:px-4 focus:py-2 focus:text-brand-foreground focus:shadow-lg"
        href="#main-content"
      >
        {t('app.skipToMain')}
      </a>

      <header class="border-b border-border-standard bg-bg-base">
        <div class="mx-auto flex max-w-[1200px] items-center justify-between px-4 py-0">
          <div class="flex-1">
            <h1
              class="text-2xl font-bold tracking-tight text-text-primary sm:text-[32px]"
              style="letter-spacing: -0.704px"
            >
              {t('app.title')}
            </h1>
            <p class="mt-0.5 text-sm text-text-secondary sm:text-lg">{t('app.subtitle')}</p>
          </div>

          <nav aria-label={t('app.navigation')} class="flex items-center gap-2">
            <LanguageSelector />
            <ExportLogsButton />
          </nav>
        </div>
      </header>

      <main
        id="main-content"
        class="mx-auto w-full max-w-[1200px] flex-1 px-4 py-8 sm:px-6 lg:px-8"
      >
        <AppUpdateNotice
          busy={isBusy()}
          hasResults={conversionResults().length > 0 || Boolean(tabGif.job())}
          onClearResults={clearResultsForReload}
          t={t}
        />
        <StatusAlerts
          t={t}
          persistenceStatus={conversionSettingsPersistenceStatus()}
          environmentSupported={environmentSupported()}
          errorContext={errorContext()}
          errorMessage={appState() === 'error' ? errorMessage() : null}
          onDismissError={handleDismissError}
          onRetry={retryWithCurrentTrim}
          canRetry={Boolean(inputFile()) && !tabGifOccupied()}
          onSelectNewFile={selectNewFile}
        />

        <ErrorBoundary
          fallback={(error, reset) => (
            <AppErrorFallback
              error={error}
              reset={reset}
              t={t}
              busy={isBusy()}
              cancelling={appState() === 'cancelling'}
              results={conversionResults()}
              hasTabGif={Boolean(tabGif.job())}
              onCancel={cancelForRecovery}
              onClearResults={() => setConversionResults([])}
            />
          )}
        >
          {/* Grid: exactly 2 direct children required (left/right columns).
              Do NOT wrap these divs — grid layout depends on direct-child relationship. */}
          <div class="mt-6 grid gap-6 sm:grid-cols-1 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,0.85fr)] lg:items-start lg:gap-8">
            {/* Left column (desktop): Dropzone + metadata */}
            <div class="min-w-0 space-y-6 order-1">
              <Show when={memoryWarning()}>
                <MemoryWarning
                  isDuringConversion={appState() === 'converting'}
                  onCancel={cancelConversion}
                  onDismiss={handleDismissMemoryWarning}
                  onReduceSettings={handleReduceSettings}
                />
              </Show>

              {/* Unified dropzone card with preview + progress (아이디어 1) */}
              <FileDropzone
                disabled={isBusy()}
                estimatedSecondsRemaining={
                  dropzoneState()?.mode === 'converting'
                    ? estimatedSecondsRemaining()
                    : dropzoneState()?.mode === 'cancelling'
                      ? null
                      : undefined
                }
                memoryUsage={
                  dropzoneState()?.mode === 'converting' || dropzoneState()?.mode === 'cancelling'
                    ? memoryUsageText()
                    : undefined
                }
                onCancel={isAnalysisOperation() ? cancelAnalysis : cancelConversion}
                cancelDisabled={appState() === 'cancelling'}
                cancelLabel={
                  appState() === 'cancelling'
                    ? t('progress.cancelling')
                    : t(
                        isAnalysisOperation()
                          ? 'dropzone.cancelAnalysis'
                          : 'dropzone.cancelConversion'
                      )
                }
                onFileSelected={(file) =>
                  clipAnalysis.beforeConversion(() => {
                    void handleFileSelected(file);
                  })
                }
                onTrimEdit={clipAnalysis.cancel}
                stepFrame={clipAnalysis.stepFrame}
                candidateEnd={clipAnalysis.candidateEnd()}
                previewUrl={videoPreviewUrl()}
                progress={
                  dropzoneState()?.mode === 'converting' || dropzoneState()?.mode === 'cancelling'
                    ? conversionProgress()
                    : dropzoneState()
                      ? null
                      : undefined
                }
                busy={dropzoneState()?.busy}
                showElapsedTime={dropzoneState()?.showElapsedTime}
                startTime={dropzoneState()?.startTime}
                status={dropzoneState()?.label}
                statusMessage={
                  dropzoneState()?.mode === 'converting'
                    ? conversionStatusMessage()
                    : dropzoneState()?.mode === 'cancelling' ||
                        dropzoneState()?.mode === 'analysis-cancelling'
                      ? t('progress.cancelling')
                      : dropzoneState()?.mode === 'analyzing'
                        ? t('progress.readingMetadata')
                        : undefined
                }
                outputSizeWarning={
                  appState() === 'converting' && conversionOutputSizeWarning()
                    ? t(
                        conversionSettings().format === 'gif' && !tabGifSelected()
                          ? 'capacity.gif'
                          : 'capacity.output'
                      )
                    : undefined
                }
                phase={
                  dropzoneState()?.mode === 'converting' || dropzoneState()?.mode === 'cancelling'
                    ? conversionPhase()
                    : undefined
                }
                outputFrames={
                  dropzoneState()?.mode === 'converting' || dropzoneState()?.mode === 'cancelling'
                    ? outputFrames()
                    : undefined
                }
                fileName={inputFile()?.name}
                fileSize={inputFile()?.size}
                metadataSummary={metadataSummary()}
                duration={videoMetadata()?.duration}
                estimatedFps={videoMetadata()?.framerate}
                trimStart={conversionSettings().trimStart}
                trimEnd={conversionSettings().trimEnd}
                onTrimChange={(start, end) =>
                  setConversionSettings({ ...conversionSettings(), trimStart: start, trimEnd: end })
                }
                onRegisterTrimSubmission={registerTrimSubmission}
              />

              {/* Video metadata: shown below dropzone when file selected but not converting */}
              <Show when={inputFile() && videoMetadata() && !isBusy()}>
                <ClipAnalysis analysis={clipAnalysis} />
                <VideoMetadataDisplay
                  fileName={inputFile()!.name}
                  fileSize={inputFile()!.size}
                  metadata={videoMetadata()!}
                />
              </Show>
            </div>

            {/* Right column (desktop): Settings */}
            <div class="lg:sticky lg:top-8 order-2">
              <SettingsPanel
                isBusy={isBusy()}
                tabGifMode={tabGif.enabled()}
                tabGifOccupied={Boolean(tabGif.job())}
                onTabGifModeChange={tabGif.setEnabled}
                isCancelling={appState() === 'cancelling' && isConversionActive()}
                isComplete={appState() === 'done'}
                isConversionActive={isConversionActive()}
                metadata={videoMetadata()}
                onCancel={cancelConversion}
                onConvert={handleConvertWithMemoryCheck}
                onFormatChange={(format) =>
                  setConversionSettings({ ...conversionSettings(), format })
                }
                onFpsChange={(fps) =>
                  setConversionSettings((settings) => withManualFps(settings, fps))
                }
                onQualityChange={(quality) =>
                  setConversionSettings({ ...conversionSettings(), quality })
                }
                onScaleChange={(scale) => setConversionSettings({ ...conversionSettings(), scale })}
                onPlayCountChange={(playCount) =>
                  setConversionSettings({ ...conversionSettings(), playCount })
                }
                onPlayCountValidityChange={setPlayCountValid}
                onSharingSettings={applyReducedSettings}
                onSmartFrameSkipChange={(mode) =>
                  setConversionSettings({ ...conversionSettings(), smartFrameSkip: mode })
                }
                settings={conversionSettings()}
              />
            </div>
          </div>

          <ResultSection
            results={conversionResults()}
            preferPreviewHidden={preferResultPreviewHidden()}
            onPreviewHidden={() => setPreferResultPreviewHidden(true)}
          />
        </ErrorBoundary>
        <TabGifResult result={tabGif} />
      </main>

      <LicenseAttribution />
      <ConfirmationModal />
    </div>
  );
};

export default App;
