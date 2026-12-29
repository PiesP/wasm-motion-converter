// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { copyBoundedCodecDescription } from '@services/codec-description';
import type {
  SerializedConversionOptions,
  SerializedDecoderConfig,
} from '@services/conversion-worker/types';
import { calcAutoDecimation, calcMemoryPressureDecimation } from '@services/encoder-common';
import {
  estimateActiveFrameBytes,
  estimateRuntimeDecodedSourceFrameBytes,
} from '@services/frame-memory';
import { resolveConversionDimensions } from '@services/frame-utils';
import { resolveOutputLimits } from '@services/output-limits';
import { resolveScale, type ConversionSettings, type VideoMetadata } from '@t/conversion-types';
import type { TranslationKey } from '@t/i18n-types';
import {
  DEFAULT_FPS,
  FRAME_PIPELINE_MEMORY_BUDGET_BYTES,
  GIF_CHUNK_STORE_MAX_BYTES,
  GIF_TARGET_FPS,
  WEBP_TARGET_FPS,
} from '@utils/constants';
import { estimateOutputBytes } from '@utils/memory-monitor';
import { getTrimmedDurationSeconds } from '@utils/trim-time';

export interface ConversionMemoryPlan {
  estimatedFrames: number;
  format: ConversionSettings['format'];
  height: number;
  sourceFps: number;
  targetFps: number;
  width: number;
}

type MemoryPressureLevel = 'ok' | 'warning' | 'critical';

export function buildConversionMemoryPlan(
  metadata: VideoMetadata | null,
  settings: ConversionSettings
): ConversionMemoryPlan | null {
  if (!metadata) return null;
  const scale = resolveScale(settings.scale, metadata);

  const sourceFps =
    Number.isFinite(metadata.framerate) && metadata.framerate > 0
      ? metadata.framerate
      : DEFAULT_FPS;
  const targetFps =
    settings.format === 'gif'
      ? GIF_TARGET_FPS[settings.quality]
      : WEBP_TARGET_FPS[settings.quality];
  const estimatedFrames =
    Number.isFinite(metadata.duration) && metadata.duration > 0
      ? Math.max(
          1,
          Math.ceil(
            (getTrimmedDurationSeconds(metadata.duration, settings.trimStart, settings.trimEnd) *
              sourceFps) /
              calcAutoDecimation(sourceFps, targetFps)
          )
        )
      : 300;

  return {
    estimatedFrames,
    format: settings.format,
    height: Math.max(1, Math.floor(metadata.height * scale)),
    sourceFps,
    targetFps,
    width: Math.max(1, Math.floor(metadata.width * scale)),
  };
}

export function reducedScale(scale: ConversionSettings['scale'], metadata: VideoMetadata | null) {
  if (!metadata && typeof scale === 'string') return scale;
  return resolveScale(scale, metadata) > 0.5 ? 0.5 : scale;
}

// An estimate can suggest a smaller job, but cannot establish a limit violation.
// Compression, coalescing, native frame layout and the selected route vary at runtime.
export function conversionAdvice(
  metadata: VideoMetadata | null,
  settings: ConversionSettings,
  tabGif = false
): TranslationKey | null {
  if (!metadata) return null;
  if (metadata.config) {
    const config = { ...metadata.config, rotation: metadata.rotation ?? 0 };
    const scale = resolveScale(settings.scale, metadata);
    if (!resolveConversionDimensions(config, { ...settings, scale })) {
      return resolveConversionDimensions(config, {
        format: 'gif',
        scale: 0.5,
        smartFrameSkip: 'off',
      })
        ? 'capacity.halfGif'
        : 'error.resolution';
    }
  }
  if (!Number.isFinite(metadata.duration) || metadata.duration <= 0) return null;
  const plan = buildConversionMemoryPlan(metadata, settings);
  if (
    !plan ||
    ![plan.width, plan.height, plan.estimatedFrames].every((n) => Number.isSafeInteger(n) && n > 0)
  )
    return null;
  const { width, height, estimatedFrames, format } = plan;
  const limits = resolveOutputLimits(format);
  if (estimatedFrames > limits.maxFrames) return 'capacity.frames';
  const { codedWidth, codedHeight } = metadata.config ?? {};
  const sourceWidth = codedWidth || metadata.width;
  const sourceHeight = codedHeight || metadata.height;
  if (Number.isSafeInteger(sourceWidth * sourceHeight * 8) && sourceWidth > 0 && sourceHeight > 0) {
    const source = estimateRuntimeDecodedSourceFrameBytes(
      sourceWidth,
      sourceHeight,
      sourceWidth,
      sourceHeight,
      null
    );
    if (
      source > FRAME_PIPELINE_MEMORY_BUDGET_BYTES ||
      width * height * 4 > FRAME_PIPELINE_MEMORY_BUDGET_BYTES ||
      source + estimateActiveFrameBytes(width, height, 'rgba') > FRAME_PIPELINE_MEMORY_BUDGET_BYTES
    )
      return 'capacity.memory';
  }
  const outputBudget =
    format === 'gif' && tabGif ? GIF_CHUNK_STORE_MAX_BYTES : limits.maxOutputBytes;
  if (estimateOutputBytes(width, height, estimatedFrames, format) > outputBudget)
    return format === 'gif' && !tabGif ? 'capacity.gif' : 'capacity.output';
  return null;
}

export function resolveMemoryPressureDecimation(
  plan: ConversionMemoryPlan,
  level: MemoryPressureLevel
): number | undefined {
  if (level !== 'critical') return undefined;
  return calcMemoryPressureDecimation(plan.sourceFps, plan.targetFps);
}

export function serializeConversionInputs(
  metadata: VideoMetadata | null,
  memoryPressureCadenceRatio: number | undefined,
  settings: ConversionSettings
): {
  serializedConfig: SerializedDecoderConfig | null;
  serializedOptions: SerializedConversionOptions;
} {
  const outputLimits = resolveOutputLimits(settings.format);
  const metadataFps = metadata?.framerate;
  const fps =
    metadataFps !== undefined && Number.isFinite(metadataFps) && metadataFps > 0
      ? metadataFps
      : DEFAULT_FPS;
  return {
    serializedConfig: serializeDecoderConfig(metadata),
    serializedOptions: {
      format: settings.format,
      quality: settings.quality,
      fps,
      scale: resolveScale(settings.scale, metadata),
      trimStart: settings.trimStart > 0 ? settings.trimStart : 0,
      trimEnd: settings.trimEnd > 0 ? settings.trimEnd : 0,
      maxFrames: outputLimits.maxFrames,
      maxOutputBytes: outputLimits.maxOutputBytes,
      memoryPressureCadenceRatio:
        memoryPressureCadenceRatio !== undefined &&
        Number.isFinite(memoryPressureCadenceRatio) &&
        memoryPressureCadenceRatio > 0
          ? memoryPressureCadenceRatio
          : undefined,
      smartFrameSkip: settings.smartFrameSkip,
      ...(settings.playCount === undefined ? {} : { playCount: settings.playCount }),
    },
  };
}

function serializeDecoderConfig(metadata: VideoMetadata | null): SerializedDecoderConfig | null {
  const decoderConfig = metadata?.config;
  if (!decoderConfig) return null;
  const colorSpace = decoderConfig.colorSpace;

  return {
    codec: decoderConfig.codec,
    codedWidth: decoderConfig.codedWidth ?? 0,
    codedHeight: decoderConfig.codedHeight ?? 0,
    ...(decoderConfig.displayAspectWidth !== undefined
      ? { displayAspectWidth: decoderConfig.displayAspectWidth }
      : {}),
    ...(decoderConfig.displayAspectHeight !== undefined
      ? { displayAspectHeight: decoderConfig.displayAspectHeight }
      : {}),
    ...(decoderConfig.hardwareAcceleration
      ? { hardwareAcceleration: decoderConfig.hardwareAcceleration }
      : {}),
    ...(colorSpace !== undefined
      ? {
          colorSpace: {
            ...(colorSpace.primaries !== undefined ? { primaries: colorSpace.primaries } : {}),
            ...(colorSpace.transfer !== undefined ? { transfer: colorSpace.transfer } : {}),
            ...(colorSpace.matrix !== undefined ? { matrix: colorSpace.matrix } : {}),
            ...(colorSpace.fullRange !== undefined ? { fullRange: colorSpace.fullRange } : {}),
          },
        }
      : {}),
    ...(decoderConfig.description
      ? { description: copyBoundedCodecDescription(decoderConfig.description) }
      : {}),
    ...(metadata.rotation !== undefined ? { rotation: metadata.rotation } : {}),
  };
}
