// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { estimatedOutputFrames } from '@hooks/conversion-handlers/conversion-planning';
import { useLocale } from '@hooks/use-locale';
import type { ConversionSettings, VideoMetadata } from '@t/conversion-types';
import { getManualFps, getTargetFps, MANUAL_FRAME_RATES } from '@utils/frame-rate';
import { createMemo, createUniqueId, For, type Component } from 'solid-js';

const FrameRateSelector: Component<{
  settings: ConversionSettings;
  metadata: VideoMetadata | null;
  disabled: boolean;
  onChange: (fps: number | undefined) => void;
}> = (props) => {
  const { t, locale } = useLocale();
  const id = createUniqueId();
  const formatter = createMemo(() => new Intl.NumberFormat(locale(), { maximumFractionDigits: 2 }));
  const estimatedFrames = createMemo(() => {
    const metadata = props.metadata;
    return metadata ? estimatedOutputFrames(metadata, props.settings) : undefined;
  });
  const formatFps = (value: number): string => t('fps.value', { fps: formatter().format(value) });
  const sourceFps = () => props.metadata?.framerate;

  return (
    <div class="mt-3 space-y-2">
      <label for={id} class="block text-sm font-medium text-text-primary">
        {t('fps.label')}
      </label>
      <select
        id={id}
        aria-describedby={id + '-help'}
        data-testid="frame-rate-select"
        class="w-full min-w-0 min-h-target-minimum rounded border border-border-standard bg-bg-elevated px-2 text-sm text-text-primary disabled:opacity-60"
        disabled={props.disabled}
        value={getManualFps(props.settings)?.toString() ?? ''}
        onChange={(event) =>
          props.onChange(event.currentTarget.value ? Number(event.currentTarget.value) : undefined)
        }
      >
        <option value="">{t('fps.auto')}</option>
        <For each={MANUAL_FRAME_RATES[props.settings.format]}>
          {(fps) => (
            <option value={fps}>{fps === 60 ? t('fps.matchSource') : formatFps(fps)}</option>
          )}
        </For>
      </select>
      <dl class="grid grid-cols-[minmax(0,1fr)_auto] gap-x-2 gap-y-1 text-xs text-text-secondary">
        <dt>{t('fps.source')}</dt>
        <dd>
          {Number.isFinite(sourceFps()) && sourceFps()! > 0
            ? formatFps(sourceFps()!)
            : t('fps.unknown')}
        </dd>
        <dt>{t('fps.target')}</dt>
        <dd data-testid="requested-fps">{formatFps(getTargetFps(props.settings))}</dd>
        <dt>{t('fps.estimatedFrames')}</dt>
        <dd data-testid="estimated-output-frames">
          {estimatedFrames() === undefined
            ? t('fps.unknown')
            : formatter().format(estimatedFrames()!)}
        </dd>
      </dl>
      <p id={id + '-help'} class="text-xs text-text-secondary">
        {t('fps.help')}
      </p>
    </div>
  );
};

export default FrameRateSelector;
