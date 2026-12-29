// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import {
  isManualFps,
  type ConversionFormat,
  type ConversionQuality,
  type ConversionSettings,
} from '@t/conversion-types';

import { GIF_TARGET_FPS, WEBP_TARGET_FPS } from './constants';

export { isManualFps, MANUAL_FRAME_RATES } from '@t/conversion-types';

export function getManualFps(
  settings: Pick<ConversionSettings, 'format' | 'gifFps' | 'webpFps'>
): number | undefined {
  const value = settings.format === 'gif' ? settings.gifFps : settings.webpFps;
  return isManualFps(settings.format, value) ? value : undefined;
}

/** Count rounded grid positions in a half-open interval for workload forecasting. */
export function estimateManualFrames(durationSeconds: number, fps: number): number {
  const durationUs = Math.round(durationSeconds * 1_000_000);
  return Math.max(1, Math.ceil(((durationUs - 0.5) * fps) / 1_000_000));
}

export function getAutoFps(format: ConversionFormat, quality: ConversionQuality): number {
  return (format === 'gif' ? GIF_TARGET_FPS : WEBP_TARGET_FPS)[quality];
}

export function getTargetFps(
  settings: Pick<ConversionSettings, 'format' | 'quality' | 'gifFps' | 'webpFps'>
): number {
  return getManualFps(settings) ?? getAutoFps(settings.format, settings.quality);
}

export function withManualFps(
  settings: ConversionSettings,
  fps: number | undefined
): ConversionSettings {
  if (settings.format === 'gif') {
    return { ...settings, gifFps: isManualFps('gif', fps) ? fps : undefined };
  }
  return { ...settings, webpFps: isManualFps('webp', fps) ? fps : undefined };
}
