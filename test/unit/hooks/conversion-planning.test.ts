// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import {
  buildConversionMemoryPlan,
  conversionAdvice,
  reducedScale,
  resolveMemoryPressureDecimation,
  serializeConversionInputs,
} from '@hooks/conversion-handlers/conversion-planning';
import { buildConversionRequest } from '@services/conversion-worker/build-conversion-request';
import { createPresentationSampler } from '@services/presentation-timing';
import type { ConversionSettings, VideoMetadata } from '@t/conversion-types';
import { describe, expect, it } from 'vite-plus/test';

const defaultSettings: ConversionSettings = {
  format: 'gif',
  quality: 'medium',
  scale: 1,
  smartFrameSkip: 'off',
  trimEnd: 0,
  trimStart: 0,
};

const defaultMetadata: VideoMetadata = {
  bitrate: 1_000_000,
  codec: 'vp9',
  config: { codec: 'vp09.00.10.08', codedHeight: 1080, codedWidth: 1920 },
  duration: 2,
  framerate: 60,
  height: 1080,
  width: 1920,
};

describe('buildConversionMemoryPlan', () => {
  it('requires metadata and estimates all settings without changing their cadence', () => {
    expect(buildConversionMemoryPlan(null, defaultSettings)).toBeNull();
    for (const quality of ['low', 'medium', 'high'] as const) {
      for (const scale of [0.25, 0.5, 0.75, 1, '720p', '480p'] as const) {
        const settings = { ...defaultSettings, quality, scale };
        const plan = buildConversionMemoryPlan(defaultMetadata, settings)!;
        const { serializedOptions } = serializeConversionInputs(
          defaultMetadata,
          undefined,
          settings
        );
        expect(plan.width).toBe(Math.floor(1920 * serializedOptions.scale));
        expect(plan.height).toBe(Math.floor(1080 * serializedOptions.scale));
        expect(serializedOptions.memoryPressureCadenceRatio).toBeUndefined();
      }
    }
  });

  it.each([
    [3840, 2160, '720p', 1280, 720],
    [2160, 3840, '720p', 720, 1280],
    [640, 480, '720p', 640, 480],
    [3840, 2160, '480p', 853, 480],
    [3840, 2160, 0.25, 960, 540],
    [1, 1, 0.25, 1, 1],
  ] as const)('fits %d × %d in %s without upscaling', (width, height, scale, w, h) => {
    expect(
      buildConversionMemoryPlan(
        { ...defaultMetadata, width, height },
        { ...defaultSettings, scale }
      )
    ).toMatchObject({ width: w, height: h });
  });

  it.each([
    ['gif', 20, 40],
    ['webp', 30, 60],
  ] as const)('plans decimated frame count and target FPS for %s', (format, targetFps, frames) => {
    const plan = buildConversionMemoryPlan(defaultMetadata, {
      ...defaultSettings,
      format,
      quality: 'high',
    });

    expect(plan).toEqual({
      estimatedFrames: frames,
      format,
      height: 1080,
      sourceFps: 60,
      targetFps,
      width: 1920,
    });
  });

  it.each([
    ['gif', 20, 200],
    ['webp', 30, 300],
  ] as const)(
    'uses the selected trim range when estimating %s memory',
    (format, targetFps, frames) => {
      const plan = buildConversionMemoryPlan(
        { ...defaultMetadata, duration: 120 },
        {
          ...defaultSettings,
          format,
          quality: 'high',
          trimEnd: 20,
          trimStart: 10,
        }
      );

      expect(plan?.estimatedFrames).toBe(frames);
      expect(plan?.targetFps).toBe(targetFps);
    }
  );

  it('plans a 60 fps low-quality trim at reduced scale and keeps the worker source rate distinct', () => {
    const settings = {
      ...defaultSettings,
      format: 'webp',
      quality: 'low',
      scale: 0.5,
      trimStart: 5,
      trimEnd: 9.266667,
      webpFps: 60,
    } as const;
    const metadata = { ...defaultMetadata, duration: 10, framerate: 30 };
    expect(buildConversionMemoryPlan(metadata, settings)).toMatchObject({
      estimatedFrames: 256,
      targetFps: 60,
      sourceFps: 30,
      width: 960,
      height: 540,
    });
    const { serializedOptions } = serializeConversionInputs(metadata, undefined, settings, 15);
    expect(serializedOptions).toMatchObject({
      fps: 30,
      manualFps: 60,
      memoryPressureTargetFps: 15,
    });
    expect(buildConversionRequest(undefined, serializedOptions)).toMatchObject({
      manualFps: 60,
      memoryPressureTargetFps: 15,
      maxFrames: 9000,
    });
    expect(
      buildConversionMemoryPlan(
        { ...metadata, duration: 150 },
        { ...settings, trimStart: 0, trimEnd: 0 }
      )?.estimatedFrames
    ).toBe(9000);
    expect(
      conversionAdvice({ ...metadata, duration: 151 }, { ...settings, trimStart: 0, trimEnd: 0 })
    ).toBe('capacity.frames');
  });

  it('uses full duration for the full-duration trim sentinel and clamps trim values', () => {
    const fullDuration = buildConversionMemoryPlan(
      { ...defaultMetadata, duration: 2 },
      { ...defaultSettings, quality: 'high', trimEnd: 0, trimStart: 0 }
    );
    const clamped = buildConversionMemoryPlan(
      { ...defaultMetadata, duration: 2 },
      { ...defaultSettings, quality: 'high', trimEnd: 20, trimStart: -10 }
    );

    expect(fullDuration?.estimatedFrames).toBe(40);
    expect(clamped?.estimatedFrames).toBe(40);
  });

  it('uses a bounded fallback frame estimate when duration is unavailable', () => {
    const plan = buildConversionMemoryPlan(
      { ...defaultMetadata, duration: 0 },
      { ...defaultSettings, quality: 'high' }
    );

    expect(plan?.estimatedFrames).toBe(300);
  });
});

describe('resolveMemoryPressureDecimation', () => {
  const plan = {
    estimatedFrames: 120,
    format: 'gif' as const,
    height: 1080,
    sourceFps: 60,
    targetFps: 20,
    width: 1920,
  };

  it.each(['ok', 'warning'] as const)('preserves configured sampling for %s memory', (level) => {
    expect(resolveMemoryPressureDecimation(plan, level)).toBeUndefined();
  });

  it('derives decimation only for critical memory pressure', () => {
    expect(resolveMemoryPressureDecimation(plan, 'critical')).toBe(4);
  });

  it('preserves fractional pressure through the serialized request and consuming sampler', () => {
    const metadata = { ...defaultMetadata, duration: 1, framerate: 21 };
    const settings = { ...defaultSettings, quality: 'high' as const };
    const memoryPlan = buildConversionMemoryPlan(metadata, settings)!;
    const requested = resolveMemoryPressureDecimation(memoryPlan, 'critical');
    expect(requested).toBe(1.4);
    const { serializedOptions } = serializeConversionInputs(metadata, requested, settings);
    const request = buildConversionRequest(new ArrayBuffer(0), serializedOptions);
    expect(request.memoryPressureCadenceRatio).toBe(1.4);
    expect(request.forceDecimation).toBeUndefined();
    const normal = createPresentationSampler(21, 21 / 20);
    const critical = createPresentationSampler(21, request.memoryPressureCadenceRatio!);
    const pts = Array.from({ length: 21 }, (_, i) => Math.round((i * 1_000_000) / 21));
    expect(pts.filter((timestamp, i) => normal(timestamp, i))).toHaveLength(20);
    expect(pts.filter((timestamp, i) => critical(timestamp, i))).toHaveLength(15);
  });
});

describe('serializeConversionInputs', () => {
  it('serializes decoder metadata and normalized settings without reading a store', () => {
    const description = new Uint8Array([0x01, 0xab, 0xff]).buffer;
    const metadata: VideoMetadata = {
      ...defaultMetadata,
      rotation: 270,
      config: {
        codec: 'avc1.640028',
        codedHeight: 1080,
        codedWidth: 1920,
        description,
        displayAspectHeight: 9,
        displayAspectWidth: 16,
        hardwareAcceleration: 'prefer-hardware',
      },
    };

    expect(
      serializeConversionInputs(metadata, 4, {
        ...defaultSettings,
        smartFrameSkip: 'medium',
        trimEnd: 1.5,
        trimStart: -1,
      })
    ).toEqual({
      serializedConfig: {
        codec: 'avc1.640028',
        codedHeight: 1080,
        codedWidth: 1920,
        description,
        displayAspectHeight: 9,
        displayAspectWidth: 16,
        hardwareAcceleration: 'prefer-hardware',
        rotation: 270,
      },
      serializedOptions: {
        memoryPressureCadenceRatio: 4,
        format: 'gif',
        fps: 60,
        maxFrames: 9000,
        maxOutputBytes: 268435456,
        quality: 'medium',
        scale: 1,
        smartFrameSkip: 'medium',
        trimEnd: 1.5,
        trimStart: 0,
      },
    });
  });

  it('copies the bounded decoder description for direct WebP conversion', () => {
    const description = new Uint8Array([0x01, 0xab, 0xff]).buffer;
    const metadata: VideoMetadata = {
      ...defaultMetadata,
      config: {
        codec: 'avc1.640028',
        codedHeight: 1080,
        codedWidth: 1920,
        description,
      },
    };

    const result = serializeConversionInputs(metadata, undefined, {
      ...defaultSettings,
      format: 'webp',
    });

    expect(result.serializedConfig?.description).toEqual(description);
    expect(result.serializedConfig?.description).not.toBe(description);
  });

  it.each(['gif', 'webp'] as const)(
    'preserves the partial decoder color space without aliasing metadata for %s',
    (format) => {
      const colorSpace = { fullRange: false };
      const metadata: VideoMetadata = {
        ...defaultMetadata,
        config: { ...defaultMetadata.config!, colorSpace },
      };

      const { serializedConfig } = serializeConversionInputs(metadata, undefined, {
        ...defaultSettings,
        format,
      });

      expect(serializedConfig?.colorSpace).toEqual({ fullRange: false });
      expect(serializedConfig?.colorSpace).not.toBe(colorSpace);
      expect(colorSpace).toEqual({ fullRange: false });
    }
  );

  it('preserves explicit decoder color fields and null unknowns', () => {
    const colorSpace = {
      primaries: 'bt709',
      transfer: 'iec61966-2-1',
      matrix: 'rgb',
      fullRange: null,
    } as const;
    const metadata: VideoMetadata = {
      ...defaultMetadata,
      config: { ...defaultMetadata.config!, colorSpace },
    };

    expect(
      serializeConversionInputs(metadata, undefined, defaultSettings).serializedConfig
    ).toEqual(expect.objectContaining({ colorSpace }));
  });

  it('keeps absent and empty decoder color metadata distinct', () => {
    const absent = serializeConversionInputs(defaultMetadata, undefined, defaultSettings);
    const empty = serializeConversionInputs(
      {
        ...defaultMetadata,
        config: { ...defaultMetadata.config!, colorSpace: {} },
      },
      undefined,
      defaultSettings
    );

    expect(absent.serializedConfig).not.toHaveProperty('colorSpace');
    expect(empty.serializedConfig).toHaveProperty('colorSpace', {});
  });

  it('preserves playback count through serialization and request construction', () => {
    for (const playCount of [0, 1, 3, 65535]) {
      const { serializedOptions } = serializeConversionInputs(null, undefined, {
        ...defaultSettings,
        playCount,
      });
      expect(serializedOptions.playCount).toBe(playCount);
      const request = buildConversionRequest(new ArrayBuffer(0), serializedOptions);
      expect(request.playCount).toBe(playCount);
    }
  });

  it('uses protocol defaults when metadata and decoder config are unavailable', () => {
    expect(serializeConversionInputs(null, undefined, defaultSettings)).toEqual({
      serializedConfig: null,
      serializedOptions: expect.objectContaining({
        memoryPressureCadenceRatio: undefined,
        fps: 30,
        trimEnd: 0,
        trimStart: 0,
      }),
    });
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, 0, -1])(
    'replaces an invalid metadata frame rate (%s) with the protocol default',
    (framerate) => {
      const result = serializeConversionInputs(
        { ...defaultMetadata, framerate },
        undefined,
        defaultSettings
      );

      expect(result.serializedOptions.fps).toBe(30);
    }
  );

  it.each([Number.NaN, Number.POSITIVE_INFINITY, 0, -1])(
    'omits an invalid memory pressure ratio (%s) from serialized options',
    (ratio) => {
      const result = serializeConversionInputs(defaultMetadata, ratio, defaultSettings);
      expect(result.serializedOptions.memoryPressureCadenceRatio).toBeUndefined();
    }
  );

  it('preserves malformed display aspect fields so the worker allocation boundary can reject them', () => {
    const metadata: VideoMetadata = {
      ...defaultMetadata,
      config: {
        codec: 'avc1.640028',
        codedHeight: 1080,
        codedWidth: 1920,
        displayAspectHeight: 1080,
        displayAspectWidth: 0,
      },
    };

    expect(
      serializeConversionInputs(metadata, undefined, defaultSettings).serializedConfig
    ).toEqual(
      expect.objectContaining({
        displayAspectHeight: 1080,
        displayAspectWidth: 0,
      })
    );
  });
});

it('warns on the selected duration and storage route without blocking conversion', () => {
  const clip = { ...defaultMetadata, duration: 600 };
  expect(conversionAdvice(clip, { ...defaultSettings, format: 'webp' })).toBe('capacity.frames');
  expect(conversionAdvice(clip, { ...defaultSettings, trimEnd: 24 })).toBe('capacity.gif');
  expect(conversionAdvice(clip, { ...defaultSettings, trimEnd: 24 }, true)).toBeNull();
  expect(conversionAdvice(clip, { ...defaultSettings, format: 'webp', trimEnd: 24 })).toBe(
    'capacity.output'
  );
  expect(
    conversionAdvice(clip, { ...defaultSettings, format: 'webp', scale: 0.25, trimEnd: 24 })
  ).toBeNull();
  expect(conversionAdvice({ ...clip, duration: 0 }, defaultSettings)).toBeNull();
});

it('preserves smaller outputs when reducing settings and keeps the special GIF guard', () => {
  const metadata = { ...defaultMetadata, width: 3840, height: 2160 };
  expect(reducedScale(0.25, metadata)).toBe(0.25);
  expect(reducedScale('720p', metadata)).toBe('720p');
  expect(reducedScale('720p', defaultMetadata)).toBe(0.5);
  const oversized = {
    ...metadata,
    width: 4096,
    height: 2458,
    config: { codec: 'vp09.00.10.08', codedWidth: 4096, codedHeight: 2458 },
  };
  expect(conversionAdvice(oversized, { ...defaultSettings, scale: 0.25 })).toBe('capacity.halfGif');
  expect(conversionAdvice(oversized, { ...defaultSettings, scale: 0.5 })).toBeNull();
  expect(conversionAdvice({ ...oversized, rotation: 90 }, defaultSettings)).toBe(
    'error.resolution'
  );
});
