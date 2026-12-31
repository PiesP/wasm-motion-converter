// SPDX-License-Identifier: MIT
// Copyright (c) 2025-2026 PiesP

import { readFileSync } from 'node:fs';

import { globalBufferPool } from '@services/buffer-pool';
import {
  clearCanvasCache,
  compareMotionSignatures,
  computeMotionSignature,
  convertRGBAToRGB,
  copyFrameToPixels,
  planHalfScaleGifSource,
  resolveConversionDimensions,
  resolveVideoDimensions,
} from '@services/frame-utils';
import { installMotionSimdModuleForTest, resetMotionSimdForTest } from '@services/motion-simd';
import { OwnedVp8MemoryAdmissionError } from '@services/owned-vp8-core';
import { OwnedVp8MemoryAdmissionError as LeafAdmissionError } from '@services/owned-vp8-memory-admission-error';
import { FRAME_PIPELINE_MEMORY_BUDGET_BYTES, MAX_FRAME_PIXEL_COUNT } from '@utils/constants';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

afterEach(() => {
  clearCanvasCache();
  vi.unstubAllGlobals();
});

describe('bounded color-aware motion signatures', () => {
  it('matches per-pixel tile assignment for empty and uneven RGB and RGBA tiles', () => {
    for (const [w, h] of [
      [1, 1],
      [7, 19],
      [17, 31],
      [37, 53],
    ] as const) {
      for (const stride of [3, 4] as const) {
        const pixels = Uint8Array.from(
          { length: w * h * stride + 7 },
          (_, i) => (i * 83 + i * i) % 256
        ).subarray(1);
        const counts = new Uint32Array(256);
        const colorSums = new Uint32Array(768);
        const minima = new Uint8Array(768).fill(255);
        const maxima = new Uint8Array(768);
        const horizontalMoments = new Float64Array(768);
        const verticalMoments = new Float64Array(768);
        for (let y = 0; y < h; y++) {
          const row = Math.floor((y * 16) / h);
          for (let x = 0; x < w; x++) {
            const col = Math.floor((x * 16) / w);
            const tile = row * 16 + col;
            counts[tile]!++;
            for (let c = 0; c < 3; c++) {
              const i = tile * 3 + c;
              const value = pixels[(y * w + x) * stride + c]!;
              colorSums[i]! += value;
              minima[i] = Math.min(minima[i]!, value);
              maxima[i] = Math.max(maxima[i]!, value);
              horizontalMoments[i]! += value * (x - Math.ceil((col * w) / 16));
              verticalMoments[i]! += value * (y - Math.ceil((row * h) / 16));
            }
          }
        }
        const means = Uint8Array.from(colorSums, (sum, i) =>
          Math.round(sum / (counts[Math.floor(i / 3)] || 1))
        );
        expect(computeMotionSignature(pixels, w, h, stride)).toEqual({
          width: w,
          height: h,
          counts,
          colorSums,
          minima,
          maxima,
          means,
          horizontalMoments,
          verticalMoments,
        });
      }
    }
  });
  const width = 128;
  const height = 128;
  const solid = (red: number, green: number, blue: number): Uint8Array => {
    const pixels = new Uint8Array(width * height * 3);
    for (let offset = 0; offset < pixels.length; offset += 3) {
      pixels.set([red, green, blue], offset);
    }
    return pixels;
  };
  const paint = (pixels: Uint8Array, x: number, y: number, color: readonly number[]): void => {
    pixels.set(color, (y * width + x) * 3);
  };
  const compare = (a: Uint8Array, b: Uint8Array) =>
    compareMotionSignatures(
      computeMotionSignature(a, width, height),
      computeMotionSignature(b, width, height)
    );

  it('retains primary and approximately equal-luminance hue changes', () => {
    const red = solid(255, 0, 0);
    const green = solid(0, 255, 0);
    const blue = solid(0, 0, 255);
    expect(compare(red, green).distance).toBeGreaterThan(100);
    expect(compare(green, blue).distance).toBeGreaterThan(100);
    // Rec. 709 luminance of these colors is about 54 in both cases.
    expect(compare(red, solid(0, 76, 0)).distance).toBeGreaterThan(100);
  });

  it('catches a local cursor or text pixel between former center samples', () => {
    const background = solid(0, 0, 0);
    const cursor = background.slice();
    paint(cursor, 1, 1, [255, 255, 255]);
    const comparison = compare(background, cursor);
    expect(comparison.globalDistance).toBeLessThan(1);
    expect(comparison.localDistance).toBeGreaterThan(100);
    expect(comparison.distance).toBe(comparison.localDistance);
  });

  it('retains a one-pixel cursor move within the same large tile', () => {
    const screenWidth = 1920;
    const screenHeight = 1080;
    const before = new Uint8Array(screenWidth * screenHeight * 3);
    const after = before.slice();
    before.set([255, 255, 255], (screenWidth + 1) * 3);
    after.set([255, 255, 255], (screenWidth + 2) * 3);
    const result = compareMotionSignatures(
      computeMotionSignature(before, screenWidth, screenHeight),
      computeMotionSignature(after, screenWidth, screenHeight)
    );
    expect(result.globalDistance).toBe(0);
    expect(result.distance).toBeGreaterThan(6); // strongest smart-skip preset
  });

  it('distinguishes high-contrast cursor appearance from a one-level codec fluctuation', () => {
    const screenWidth = 1920;
    const screenHeight = 1080;
    const background = new Uint8Array(screenWidth * screenHeight * 3);
    background.set([255, 255, 255], (screenWidth + 20) * 3);
    const noise = background.slice();
    noise.set([1, 1, 1], (screenWidth + 1) * 3);
    const cursor = background.slice();
    cursor.set([255, 255, 255], (screenWidth + 1) * 3);
    const baseline = computeMotionSignature(background, screenWidth, screenHeight);
    expect(
      compareMotionSignatures(computeMotionSignature(noise, screenWidth, screenHeight), baseline)
        .distance
    ).toBeLessThanOrEqual(1.5);
    expect(
      compareMotionSignatures(computeMotionSignature(cursor, screenWidth, screenHeight), baseline)
        .distance
    ).toBeGreaterThan(6);
  });

  it('detects scene cuts and gradual motion while tolerating small compression noise', () => {
    const background = solid(30, 50, 70);
    const noisy = background.slice();
    for (let index = 0; index < noisy.length; index += 3) {
      noisy[index] = index % 2 === 0 ? 31 : 29;
    }
    expect(compare(background, noisy).distance).toBeLessThanOrEqual(2);
    expect(compare(background, solid(160, 100, 40)).distance).toBeGreaterThan(50);

    const first = background.slice();
    const second = background.slice();
    paint(first, 7, 7, [255, 255, 255]);
    paint(second, 8, 7, [255, 255, 255]);
    expect(compare(first, second).distance).toBeGreaterThan(6);
  });

  it('ignores opaque alpha and validates the bounded input and frame geometry', () => {
    const rgb = solid(12, 34, 56);
    const rgba = new Uint8Array(width * height * 4);
    for (let pixel = 0; pixel < width * height; pixel++) {
      rgba.set([12, 34, 56, pixel % 2], pixel * 4);
    }
    expect(computeMotionSignature(rgb, width, height)).toEqual(
      computeMotionSignature(rgba, width, height, 4)
    );
    expect(() => computeMotionSignature(rgb, width, height + 1)).toThrow(RangeError);
    expect(() => computeMotionSignature(rgb, MAX_FRAME_PIXEL_COUNT + 1, 1)).toThrow(RangeError);
    expect(() =>
      compareMotionSignatures(
        computeMotionSignature(rgb, width, height),
        computeMotionSignature(rgb.subarray(0, 3), 1, 1)
      )
    ).toThrow(RangeError);
  });
});

describe('resolveVideoDimensions', () => {
  it('prefers display aspect dimensions for square-pixel animation output', () => {
    expect(
      resolveVideoDimensions({
        codedWidth: 720,
        codedHeight: 576,
        displayAspectWidth: 1024,
        displayAspectHeight: 576,
      })
    ).toEqual({ width: 1024, height: 576 });
  });

  it('swaps square-pixel dimensions for quarter-turn container rotation', () => {
    expect(
      resolveVideoDimensions({
        codedWidth: 80,
        codedHeight: 48,
        displayAspectWidth: 80,
        displayAspectHeight: 48,
        rotation: 270,
      })
    ).toEqual({ width: 48, height: 80 });
  });

  it.each([
    ['zero', 0, 576],
    ['negative', -1, 576],
    ['fractional', 1024.5, 576],
    ['NaN', Number.NaN, 576],
    ['infinite', Number.POSITIVE_INFINITY, 576],
    ['incomplete', 1024, undefined],
  ])(
    'rejects %s display aspect dimensions instead of falling back to coded size',
    (_name, width, height) => {
      expect(
        resolveVideoDimensions({
          codedWidth: 720,
          codedHeight: 576,
          displayAspectWidth: width,
          displayAspectHeight: height,
        })
      ).toBeNull();
    }
  );

  it('rejects display aspect dimensions above the per-frame working-memory budget', () => {
    expect(
      resolveVideoDimensions({
        codedWidth: 720,
        codedHeight: 576,
        displayAspectWidth: MAX_FRAME_PIXEL_COUNT + 1,
        displayAspectHeight: 1,
      })
    ).toBeNull();
  });

  it('accepts dimensions at the conservative per-frame working-memory boundary', () => {
    expect(
      resolveVideoDimensions({
        displayAspectWidth: MAX_FRAME_PIXEL_COUNT,
        displayAspectHeight: 1,
      })
    ).toEqual({ width: MAX_FRAME_PIXEL_COUNT, height: 1 });
  });

  it.each([
    ['coded', { codedWidth: Number.MAX_SAFE_INTEGER, codedHeight: 2 }],
    ['raw display', { displayWidth: Number.MAX_SAFE_INTEGER, displayHeight: 2 }],
  ])('rejects unsafe %s dimensions at the shared allocation boundary', (_name, config) => {
    expect(resolveVideoDimensions(config)).toBeNull();
  });
});

describe('half-scale GIF geometry', () => {
  const config = { codedWidth: 4096, codedHeight: 2458 };
  const gif = { format: 'gif', scale: 0.5, smartFrameSkip: 'off' } as const;

  it('reserves two source frames and one target without changing the ordinary limit', () => {
    expect(resolveVideoDimensions(config)).toBeNull();
    expect(resolveConversionDimensions(config, gif)).toEqual({ width: 4096, height: 2458 });
    expect(planHalfScaleGifSource(config, gif)).toMatchObject({
      configuredAboveCap: true,
      sourceBytes: 85_561_344,
      frameBytes: FRAME_PIPELINE_MEMORY_BUDGET_BYTES,
    });
    expect(planHalfScaleGifSource({ ...config, codedHeight: 2457 }, gif)).toMatchObject({
      configuredAboveCap: false,
      frameBytes: 200_434_688,
    });
  });

  it('budgets both widened below-cap VP9 slots and retains the existing above-cap limit', () => {
    const vp9 = { codec: 'vp09.00.10.08', codedWidth: 3920, codedHeight: 2560 };
    expect(planHalfScaleGifSource(vp9, gif)).toMatchObject({
      maxCodedWidth: 3984,
      wider: {
        maxCodedWidth: 4000,
        sourceBytes: 81_920_000,
        frameBytes: 200_687_616,
      },
    });
    expect(planHalfScaleGifSource({ ...vp9, codec: 'vp09.02.10.10' }, gif)).toMatchObject({
      maxCodedWidth: 3984,
      wider: undefined,
    });
    expect(planHalfScaleGifSource({ ...vp9, codedWidth: 3968 }, gif)).toMatchObject({
      configuredAboveCap: true,
      maxCodedWidth: 4032,
      wider: undefined,
    });
    expect(planHalfScaleGifSource({ ...vp9, ...config, codedHeight: 2460 }, gif)).toMatchObject({
      configuredAboveCap: true,
      maxCodedWidth: 4160,
    });
  });

  it('admits the 2504 fixture and keeps the 192 MiB byte boundary', () => {
    const larger = { ...config, codedHeight: 2504 };
    expect(resolveVideoDimensions(larger)).toBeNull();
    expect(resolveConversionDimensions(larger, gif)).toEqual({ width: 4096, height: 2504 });
    expect(planHalfScaleGifSource(larger, gif)).toMatchObject({
      configuredAboveCap: true,
      sourceBytes: 85_278_720,
      frameBytes: FRAME_PIPELINE_MEMORY_BUDGET_BYTES,
    });
    expect(resolveConversionDimensions({ ...larger, codedHeight: 2552 }, gif)).toEqual({
      width: 4096,
      height: 2552,
    });
    expect(resolveConversionDimensions({ ...larger, codedHeight: 2554 }, gif)).toBeNull();
  });

  it('keeps the frame byte budget and other product routes unchanged', () => {
    expect(resolveConversionDimensions(config, { ...gif, scale: 1 })).toBeNull();
    expect(resolveConversionDimensions(config, { ...gif, format: 'webp' })).toBeNull();
    expect(resolveConversionDimensions(config, { ...gif, smartFrameSkip: 'adaptive' })).toBeNull();
    expect(resolveConversionDimensions({ ...config, rotation: 90 }, gif)).toBeNull();
    expect(resolveConversionDimensions({ ...config, displayAspectWidth: 4096 }, gif)).toBeNull();
    expect(
      resolveConversionDimensions({ ...config, codedWidth: Number.MAX_SAFE_INTEGER }, gif)
    ).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════════════
// clearCanvasCache
// ═══════════════════════════════════════════════════════════════════

describe('clearCanvasCache', () => {
  it('does not throw when cache is empty', () => {
    expect(() => clearCanvasCache()).not.toThrow();
  });

  it('is idempotent — calling twice does not throw', () => {
    clearCanvasCache();
    expect(() => clearCanvasCache()).not.toThrow();
  });

  it('closes transient bitmaps and releases cached canvas backing stores', async () => {
    const canvases: Array<{ width: number; height: number }> = [];
    const closeBitmap = vi.fn();
    const backing = new Uint8ClampedArray([
      97, 255, 0, 0, 0, 0, 255, 0, 48, 0, 0, 255, 128, 255, 255, 255, 255, 93,
    ]);
    const original = backing.slice();
    const context = {
      clearRect: vi.fn(),
      drawImage: vi.fn(),
      getImageData: vi.fn(() => ({ data: backing.subarray(1) })),
    };
    class FakeOffscreenCanvas {
      width: number;
      height: number;

      constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
        canvases.push(this);
      }

      getContext(): typeof context {
        return context;
      }
    }
    vi.stubGlobal('OffscreenCanvas', FakeOffscreenCanvas);
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => ({ width: 2, height: 2, close: closeBitmap }))
    );
    const frame = {
      codedWidth: 4,
      codedHeight: 4,
      displayWidth: 4,
      displayHeight: 4,
    } as VideoFrame;

    const rgb = await copyFrameToPixels(frame, 2, 2, { copyPath: null }, 'rgb');

    expect([...rgb.subarray(0, 12)]).toEqual([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255]);
    expect(backing).toEqual(original);
    expect(closeBitmap).toHaveBeenCalledOnce();
    expect(canvases).toEqual([{ width: 2, height: 2 }]);
    globalBufferPool.release(rgb);

    clearCanvasCache();

    expect(canvases).toEqual([{ width: 0, height: 0 }]);
  });

  it('does not retry a Canvas copy after a pooled RGB admission failure', async () => {
    expect(OwnedVp8MemoryAdmissionError).toBe(LeafAdmissionError);
    globalBufferPool.clear();
    const closeBitmap = vi.fn();
    const context = {
      clearRect: vi.fn(),
      drawImage: vi.fn(),
      getImageData: vi.fn(() => ({ data: new Uint8ClampedArray(2 * 2 * 4) })),
    };
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        getContext(): typeof context {
          return context;
        }
      }
    );
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => ({ close: closeBitmap }))
    );
    const memoryError = new OwnedVp8MemoryAdmissionError('pooled RGB ceiling');
    const removeGuard = globalBufferPool.installGrowthGuard(() => {
      throw memoryError;
    });
    const frame = {
      codedWidth: 4,
      codedHeight: 4,
      displayWidth: 4,
      displayHeight: 4,
    } as VideoFrame;
    try {
      const strategy = { copyPath: null };
      await expect(copyFrameToPixels(frame, 2, 2, strategy, 'rgb')).rejects.toBe(memoryError);
      expect(strategy.copyPath).toBeNull();
      expect(closeBitmap).toHaveBeenCalledOnce();
      expect(context.drawImage).toHaveBeenCalledOnce();
    } finally {
      removeGuard();
    }
  });
});

describe('opaque RGBA frame copying', () => {
  it('applies clockwise container rotation through the canvas path', async () => {
    const context2d = {
      clearRect: vi.fn(),
      drawImage: vi.fn(),
      getImageData: vi.fn(() => ({ data: new Uint8ClampedArray(48 * 80 * 4) })),
      rotate: vi.fn(),
      setTransform: vi.fn(),
      translate: vi.fn(),
    };
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        getContext(): typeof context2d {
          return context2d;
        }
      }
    );
    const frame = {
      codedHeight: 64,
      codedWidth: 80,
      displayHeight: 48,
      displayWidth: 80,
    } as VideoFrame;

    const rgba = await copyFrameToPixels(frame, 48, 80, { copyPath: null }, 'rgba', 270);

    expect(context2d.translate).toHaveBeenCalledWith(0, 80);
    expect(context2d.rotate).toHaveBeenCalledWith(-Math.PI / 2);
    expect(context2d.drawImage).toHaveBeenCalledWith(frame, 0, 0, 80, 48);
    expect(rgba).toHaveLength(48 * 80 * 4);
  });

  it('uses and caches the successful RGBX strategy while forcing opaque alpha', async () => {
    const attemptedFormats: VideoPixelFormat[] = [];
    const frame = {
      allocationSize: () => 8,
      codedHeight: 1,
      codedWidth: 2,
      copyTo: async (destination: AllowSharedBufferSource, options: VideoFrameCopyToOptions) => {
        attemptedFormats.push(options.format!);
        const bytes = new Uint8Array(
          ArrayBuffer.isView(destination) ? destination.buffer : destination
        );
        bytes.set([10, 20, 30, 0, 40, 50, 60, 7]);
        return [{ offset: 0, stride: 8 }];
      },
      displayHeight: 1,
      displayWidth: 2,
    } as unknown as VideoFrame;
    const context = { copyPath: null };

    const first = await copyFrameToPixels(frame, 2, 1, context, 'rgba');
    const second = await copyFrameToPixels(frame, 2, 1, context, 'rgba');

    expect([...first.subarray(0, 8)]).toEqual([10, 20, 30, 255, 40, 50, 60, 255]);
    expect([...second.subarray(0, 8)]).toEqual([10, 20, 30, 255, 40, 50, 60, 255]);
    expect(context.copyPath).toBe('RGBX');
    expect(attemptedFormats).toEqual(['RGBX', 'RGBX']);
    globalBufferPool.release(first);
    globalBufferPool.release(second);
  });

  it('normalizes and caches BGRA after earlier native formats fail', async () => {
    const attemptedFormats: VideoPixelFormat[] = [];
    const frame = {
      allocationSize: () => 4,
      codedHeight: 1,
      codedWidth: 1,
      copyTo: async (destination: AllowSharedBufferSource, options: VideoFrameCopyToOptions) => {
        attemptedFormats.push(options.format!);
        if (options.format !== 'BGRA') throw new Error('unsupported format');
        const bytes = new Uint8Array(
          ArrayBuffer.isView(destination) ? destination.buffer : destination
        );
        bytes.set([30, 20, 10, 4]);
        return [{ offset: 0, stride: 4 }];
      },
      displayHeight: 1,
      displayWidth: 1,
    } as unknown as VideoFrame;
    const context = { copyPath: null };

    const first = await copyFrameToPixels(frame, 1, 1, context, 'rgba');
    attemptedFormats.length = 0;
    const second = await copyFrameToPixels(frame, 1, 1, context, 'rgba');

    expect([...first.subarray(0, 4)]).toEqual([10, 20, 30, 255]);
    expect([...second.subarray(0, 4)]).toEqual([10, 20, 30, 255]);
    expect(context.copyPath).toBe('BGRA');
    expect(attemptedFormats).toEqual(['BGRA']);
    globalBufferPool.release(first);
    globalBufferPool.release(second);
  });

  it('recovers when a later frame no longer supports the cached native strategy', async () => {
    let frameNumber = 0;
    const attempts: VideoPixelFormat[] = [];
    const frame = {
      allocationSize: () => 4,
      codedHeight: 1,
      codedWidth: 1,
      copyTo: async (destination: AllowSharedBufferSource, options: VideoFrameCopyToOptions) => {
        attempts.push(options.format!);
        if (frameNumber === 1 && options.format === 'RGBX') {
          throw new Error('RGBX disappeared');
        }
        if (frameNumber === 1 && options.format !== 'RGBA') {
          throw new Error('use RGBA');
        }
        const bytes = new Uint8Array(
          ArrayBuffer.isView(destination) ? destination.buffer : destination
        );
        bytes.set([10, 20, 30, 0]);
        return [{ offset: 0, stride: 4 }];
      },
      displayHeight: 1,
      displayWidth: 1,
    } as unknown as VideoFrame;
    const context = { copyPath: null };

    const first = await copyFrameToPixels(frame, 1, 1, context, 'rgba');
    frameNumber = 1;
    attempts.length = 0;
    const second = await copyFrameToPixels(frame, 1, 1, context, 'rgba');

    expect([...first.subarray(0, 4)]).toEqual([10, 20, 30, 255]);
    expect([...second.subarray(0, 4)]).toEqual([10, 20, 30, 255]);
    expect(attempts).toEqual(['RGBX', 'RGBA']);
    expect(context.copyPath).toBe('RGBA');
    globalBufferPool.release(first);
    globalBufferPool.release(second);
  });

  it('returns an exact opaque Canvas view and reuses the Canvas strategy', async () => {
    const nativeCopy = vi.fn(async () => {
      throw new Error('native copy must not run');
    });
    const imageData = new Uint8ClampedArray([10, 20, 30, 0, 40, 50, 60, 4]);
    const ownershipEvents: string[] = [];
    const context2d = {
      clearRect: vi.fn(),
      drawImage: vi.fn(() => ownershipEvents.push('draw')),
      getImageData: vi.fn(() => {
        ownershipEvents.push('readback');
        return { data: imageData };
      }),
    };
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        getContext(): typeof context2d {
          return context2d;
        }
      }
    );
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => ({ close: () => ownershipEvents.push('close') }))
    );
    const frame = {
      allocationSize: () => 8,
      codedHeight: 2,
      codedWidth: 2,
      copyTo: nativeCopy,
      displayHeight: 2,
      displayWidth: 2,
    } as unknown as VideoFrame;
    const context = { copyPath: null };

    const scaled = await copyFrameToPixels(frame, 2, 1, context, 'rgba');
    const cached = await copyFrameToPixels(frame, 2, 1, context, 'rgba');

    expect(scaled.byteLength).toBe(8);
    expect(scaled.buffer).toBe(imageData.buffer);
    expect([...scaled]).toEqual([10, 20, 30, 255, 40, 50, 60, 255]);
    expect([...cached]).toEqual([...scaled]);
    expect(context.copyPath).toBe('canvas');
    expect(nativeCopy).not.toHaveBeenCalled();
    expect(ownershipEvents).toEqual(['draw', 'close', 'readback', 'draw', 'close', 'readback']);
  });

  it('copies identity-sized Canvas frames directly without creating a bitmap', async () => {
    const frame = {
      allocationSize: () => 4,
      codedHeight: 1,
      codedWidth: 1,
      copyTo: vi.fn(async () => {
        throw new Error('force the canvas fallback');
      }),
      displayHeight: 1,
      displayWidth: 1,
    } as unknown as VideoFrame;
    const imageData = new Uint8ClampedArray([10, 20, 30, 0]);
    const context2d = {
      clearRect: vi.fn(),
      drawImage: vi.fn(),
      getImageData: vi.fn(() => ({ data: imageData })),
    };
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        getContext(): typeof context2d {
          return context2d;
        }
      }
    );
    const createBitmap = vi.fn(async () => ({ close: vi.fn() }));
    vi.stubGlobal('createImageBitmap', createBitmap);

    const copied = await copyFrameToPixels(frame, 1, 1, { copyPath: null }, 'rgba');

    expect([...copied]).toEqual([10, 20, 30, 255]);
    expect(context2d.drawImage).toHaveBeenCalledWith(frame, 0, 0);
    expect(createBitmap).not.toHaveBeenCalled();
    globalBufferPool.release(copied);
  });

  it('samples identical RGB values from packed RGB and opaque RGBA', () => {
    const rgb = new Uint8Array(8 * 8 * 3);
    const rgba = new Uint8Array(8 * 8 * 4);
    for (let index = 0; index < 64; index++) {
      const value = index * 3;
      rgb.set([value, value + 1, value + 2], index * 3);
      rgba.set([value, value + 1, value + 2, 255], index * 4);
    }

    expect(computeMotionSignature(rgba, 8, 8, 4)).toEqual(computeMotionSignature(rgb, 8, 8, 3));
  });
});

// ═══════════════════════════════════════════════════════════════════
// convertRGBAToRGB
// ═══════════════════════════════════════════════════════════════════

describe('convertRGBAToRGB', () => {
  it('strips alpha channel from RGBA pixels', () => {
    const rgba = new Uint8Array([255, 128, 64, 200]);
    const rgb = convertRGBAToRGB(rgba, 1, 1, 'RGBA');
    // BufferPool.acquire rounds up to power of 2 — 3 bytes → 4 bytes bucket
    expect(rgb.byteLength).toBeGreaterThanOrEqual(3);
    expect(rgb[0]).toBe(255);
    expect(rgb[1]).toBe(128);
    expect(rgb[2]).toBe(64);
  });

  it('handles multiple pixels correctly (RGBA)', () => {
    const rgba = new Uint8Array([255, 0, 0, 255, 0, 255, 0, 128, 0, 0, 255, 64]);
    const rgb = convertRGBAToRGB(rgba, 3, 1, 'RGBA');
    // 3 pixels × 3 bytes = 9 bytes, pool rounds to 16
    expect(rgb.byteLength).toBeGreaterThanOrEqual(9);
    expect(rgb[0]).toBe(255);
    expect(rgb[1]).toBe(0);
    expect(rgb[2]).toBe(0);
    expect(rgb[3]).toBe(0);
    expect(rgb[4]).toBe(255);
    expect(rgb[5]).toBe(0);
    expect(rgb[6]).toBe(0);
    expect(rgb[7]).toBe(0);
    expect(rgb[8]).toBe(255);
  });

  it('handles transparent pixel (alpha=0)', () => {
    const rgba = new Uint8Array([100, 200, 50, 0]);
    const rgb = convertRGBAToRGB(rgba, 1, 1, 'RGBA');
    expect(rgb.byteLength).toBeGreaterThanOrEqual(3);
    expect(rgb[0]).toBe(100);
    expect(rgb[1]).toBe(200);
    expect(rgb[2]).toBe(50);
  });

  it('handles full-opacity pixel (alpha=255) unchanged', () => {
    const rgba = new Uint8Array([10, 20, 30, 255]);
    const rgb = convertRGBAToRGB(rgba, 1, 1, 'RGBA');
    expect(rgb.byteLength).toBeGreaterThanOrEqual(3);
    expect(rgb[0]).toBe(10);
    expect(rgb[1]).toBe(20);
    expect(rgb[2]).toBe(30);
  });

  it('handles BGRA format (little-endian byte order)', () => {
    // BGRA: B=byte0, G=byte1, R=byte2, A=byte3
    const bgra = new Uint8Array([64, 128, 255, 200]);
    const rgb = convertRGBAToRGB(bgra, 1, 1, 'BGRA');
    expect(rgb.byteLength).toBeGreaterThanOrEqual(3);
    expect(rgb[0]).toBe(255);
    expect(rgb[1]).toBe(128);
    expect(rgb[2]).toBe(64);
  });

  it('throws when source buffer is too small', () => {
    const tooSmall = new Uint8Array([255, 0]); // 2 bytes, needs 4
    expect(() => convertRGBAToRGB(tooSmall, 1, 1, 'RGBA')).toThrow(RangeError);
  });

  it('accepts empty input for zero dimensions', () => {
    const rgba = new Uint8Array([]);
    // The zero-byte source satisfies the zero-byte bound; acquire(0) returns
    // a zero-byte buffer rather than a minimum one-byte bucket.
    expect(() => convertRGBAToRGB(rgba, 0, 0, 'RGBA')).not.toThrow();
  });
});

describe('GIF copyFrameToPixels fast paths', () => {
  it('draws scaled frames directly without createImageBitmap and preserves alpha when requested', async () => {
    const imageData = new Uint8ClampedArray([11, 22, 33, 7, 44, 55, 66, 9]);
    const context2d = {
      clearRect: vi.fn(),
      drawImage: vi.fn(),
      getImageData: vi.fn(() => ({ data: imageData })),
    };
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        getContext(): typeof context2d {
          return context2d;
        }
      }
    );
    const createBitmap = vi.fn(async () => ({ close: vi.fn() }));
    vi.stubGlobal('createImageBitmap', createBitmap);
    const frame = {
      codedWidth: 4,
      codedHeight: 4,
      displayWidth: 4,
      displayHeight: 4,
    } as unknown as VideoFrame;

    const rgba = await copyFrameToPixels(frame, 2, 1, { copyPath: null }, 'rgba', 0, {
      directCanvasScale: true,
      skipAlphaNormalization: true,
    });

    expect(createBitmap).not.toHaveBeenCalled();
    expect(context2d.drawImage).toHaveBeenCalledWith(frame, 0, 0, 2, 1);
    expect([...rgba]).toEqual([11, 22, 33, 7, 44, 55, 66, 9]);
  });

  it('skips alpha rewrite on RGBX while still swapping channels on BGRA', async () => {
    const rgbxFrame = {
      allocationSize: () => 4,
      codedHeight: 1,
      codedWidth: 1,
      displayHeight: 1,
      displayWidth: 1,
      copyTo: async (dest: AllowSharedBufferSource) => {
        new Uint8Array(ArrayBuffer.isView(dest) ? dest.buffer : dest).set([10, 20, 30, 5]);
        return [{ offset: 0, stride: 4 }];
      },
    } as unknown as VideoFrame;
    const rgbx = await copyFrameToPixels(rgbxFrame, 1, 1, { copyPath: 'RGBX' }, 'rgba', 0, {
      skipAlphaNormalization: true,
    });
    expect([...rgbx.subarray(0, 4)]).toEqual([10, 20, 30, 5]);
    globalBufferPool.release(rgbx);

    const bgraFrame = {
      allocationSize: () => 4,
      codedHeight: 1,
      codedWidth: 1,
      displayHeight: 1,
      displayWidth: 1,
      copyTo: async (dest: AllowSharedBufferSource) => {
        new Uint8Array(ArrayBuffer.isView(dest) ? dest.buffer : dest).set([30, 20, 10, 5]);
        return [{ offset: 0, stride: 4 }];
      },
    } as unknown as VideoFrame;
    const bgra = await copyFrameToPixels(bgraFrame, 1, 1, { copyPath: 'BGRA' }, 'rgba', 0, {
      skipAlphaNormalization: true,
    });
    expect([...bgra.subarray(0, 4)]).toEqual([10, 20, 30, 5]);
    globalBufferPool.release(bgra);
  });

  it('matches JS computeMotionSignature exactly with WASM SIMD128 across sizes, strides, and reuse', () => {
    const gifWasmBytes = readFileSync(
      new URL('../../../src/services/gif-scalar-quantizer.wasm', import.meta.url)
    );
    const gifWasmModule = new WebAssembly.Module(gifWasmBytes);
    const cases: Array<{ width: number; height: number; stride: 3 | 4 }> = [
      { width: 320, height: 240, stride: 4 },
      { width: 64, height: 48, stride: 4 },
      { width: 15, height: 17, stride: 4 },
      { width: 8, height: 8, stride: 4 },
      { width: 64, height: 48, stride: 3 },
      { width: 8, height: 8, stride: 3 },
    ];
    try {
      for (const { width, height, stride } of cases) {
        const pixels = new Uint8Array(width * height * stride);
        for (let i = 0; i < pixels.length; i++) {
          pixels[i] = (i * 37 + (i >> 3) * 19 + 13) & 255;
        }
        installMotionSimdModuleForTest(null);
        const jsSig = computeMotionSignature(pixels, width, height, stride);

        installMotionSimdModuleForTest(gifWasmModule);
        const wasmSig = computeMotionSignature(pixels, width, height, stride);

        expect(wasmSig.width).toBe(jsSig.width);
        expect(wasmSig.height).toBe(jsSig.height);
        expect(wasmSig.counts).toEqual(jsSig.counts);
        expect(wasmSig.colorSums).toEqual(jsSig.colorSums);
        expect(wasmSig.means).toEqual(jsSig.means);
        expect(wasmSig.minima).toEqual(jsSig.minima);
        expect(wasmSig.maxima).toEqual(jsSig.maxima);
        expect(wasmSig.horizontalMoments).toEqual(jsSig.horizontalMoments);
        expect(wasmSig.verticalMoments).toEqual(jsSig.verticalMoments);
      }
    } finally {
      resetMotionSimdForTest();
    }
  });
});
