// SPDX-License-Identifier: MIT
// Copyright (c) 2025 PiesP

import { classifyConversionError } from '@utils/classify-conversion-error';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

describe('classifyConversionError', () => {
  it('identifies the decoded frame limit from direct and Worker errors', () => {
    const message = 'Conversion failed: Decoded frame dimensions exceed the per-frame memory limit';
    const expected = { code: 'FRAME_DIMENSION_LIMIT', type: 'resolution' };
    expect(classifyConversionError(message, null)).toMatchObject(expected);
    expect(
      classifyConversionError(
        'Changed diagnostic',
        null,
        undefined,
        undefined,
        'FRAME_DIMENSION_LIMIT'
      )
    ).toMatchObject(expected);
    expect(
      classifyConversionError(message, null, undefined, undefined, 'OUT_OF_MEMORY')
    ).toMatchObject({
      code: 'OUT_OF_MEMORY',
      type: 'memory',
    });
  });

  it.each([
    ['GIF output byte limit exceeded (268435456)', 'OUTPUT_BYTE_LIMIT', 'outputSize'],
    ['WebP output frame limit exceeded (9000)', 'OUTPUT_FRAME_LIMIT', 'outputFrames'],
    [
      'Decoder input packet limit exceeded (36000 packet limit)',
      'INPUT_PACKET_LIMIT',
      'inputPackets',
    ],
  ] as const)('classifies %s and retains the producer code', (diagnostic, code, type) => {
    expect(classifyConversionError(diagnostic, null)).toMatchObject({ code, type });
    expect(
      classifyConversionError('Reworded diagnostic', null, undefined, undefined, code)
    ).toMatchObject({ code, type });
  });

  it('uses a producer memory code when diagnostic wording does not match a rule', () => {
    const message = 'Main-thread memory estimate reached 240MB of 256MB limit';
    expect(classifyConversionError(message, null)).toMatchObject({
      type: 'general',
      code: 'UNKNOWN',
    });
    const context = classifyConversionError(message, null, undefined, undefined, 'OUT_OF_MEMORY');
    expect(context).toMatchObject({ type: 'memory', code: 'OUT_OF_MEMORY' });
    expect(context.suggestion).toContain('smaller video');
    expect(context.originalError).toBe(message);
    expect(
      classifyConversionError(
        'Diagnostic wording changed',
        null,
        undefined,
        undefined,
        'OUT_OF_MEMORY'
      )
    ).toMatchObject({ type: 'memory', code: 'OUT_OF_MEMORY' });
  });

  it('retains known timeout, codec, decoder and encoder codes while untyped errors use text', () => {
    for (const [code, type] of [
      ['TIMEOUT', 'timeout'],
      ['CODEC_NOT_SUPPORTED', 'codec'],
      ['DECODER_ERROR', 'format'],
      ['ENCODER_ERROR', 'format'],
    ] as const) {
      expect(
        classifyConversionError('Changed diagnostic', null, undefined, undefined, code)
      ).toMatchObject({
        code,
        type,
      });
    }
    expect(classifyConversionError('Changed diagnostic', null)).toMatchObject({
      type: 'general',
      code: 'UNKNOWN',
    });
  });

  beforeEach(() => {
    vi.spyOn(performance, 'now').mockReturnValue(1000);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('timeout errors', () => {
    it('classifies watchdog stall', () => {
      const result = classifyConversionError('Conversion stalled — no progress', null);
      expect(result.type).toBe('timeout');
      expect(result.phase).toBe('watchdog_timeout');
      expect(result.suggestion).toContain('stall');
    });

    it('classifies conversion timeout', () => {
      const result = classifyConversionError('Conversion timed out after 60s', null);
      expect(result.type).toBe('timeout');
      expect(result.phase).toBe('timeout');
      expect(result.suggestion).toContain('too long');
    });

    it('classifies "took too long" as timeout', () => {
      const result = classifyConversionError('The operation took too long to complete', null);
      expect(result.type).toBe('timeout');
    });
  });

  describe('memory errors', () => {
    it('classifies out of memory', () => {
      const result = classifyConversionError('Out of memory error', null);
      expect(result.type).toBe('memory');
      expect(result.suggestion).toContain('memory');
    });

    it('classifies OOM', () => {
      const result = classifyConversionError('OOM killed process', null);
      expect(result.type).toBe('memory');
    });

    it('classifies abort (non-user)', () => {
      const result = classifyConversionError('Operation aborted due to WASM memory limit', null);
      expect(result.type).toBe('memory');
    });

    it('does NOT classify user cancellation as memory error', () => {
      const result = classifyConversionError('Cancelled by user', null);
      expect(result.type).not.toBe('memory');
    });
  });

  describe('codec errors', () => {
    it('classifies AV1+GIF combination', () => {
      const meta = {
        width: 1920,
        height: 1080,
        duration: 5,
        codec: 'av1',
        framerate: 30,
        bitrate: 5000000,
      };
      const result = classifyConversionError('AV1 codec not supported for GIF', meta);
      expect(result.type).toBe('codec');
      expect(result.phase).toBe('av1_gif_conversion_failure');
    });

    it('classifies AV1 decode failure', () => {
      const meta = {
        width: 1920,
        height: 1080,
        duration: 5,
        codec: 'av01',
        framerate: 30,
        bitrate: 5000000,
      };
      const result = classifyConversionError('AV01 codec decode failure', meta);
      expect(result.type).toBe('codec');
      expect(result.phase).toBe('av1_decode_failure');
    });

    it('classifies generic codec error', () => {
      const result = classifyConversionError('Decoder not found for this format', null);
      expect(result.type).toBe('codec');
      expect(result.phase).toBe('codec_error');
    });

    it('classifies WebCodecs failure', () => {
      const result = classifyConversionError('WebCodecs hardware acceleration not available', null);
      expect(result.type).toBe('codec');
      expect(result.phase).toBe('webcodecs_decode_failure');
    });
  });

  describe('format errors', () => {
    it('classifies WebP format error', () => {
      const result = classifyConversionError('libwebp encoding failed', null);
      expect(result.type).toBe('format');
      expect(result.suggestion).toContain('WebP');
    });
  });

  describe('general errors', () => {
    it('classifies worker init failure', () => {
      const result = classifyConversionError('Failed to initialize worker thread', null);
      expect(result.type).toBe('general');
      expect(result.phase).toBe('worker_init_failure');
    });

    it('classifies cross-origin / SharedArrayBuffer error', () => {
      const result = classifyConversionError(
        'SharedArrayBuffer not available — check COOP/COEP',
        null
      );
      expect(result.type).toBe('general');
      expect(result.phase).toBe('worker_error');
      expect(result.suggestion).toContain('COOP/COEP');
    });

    it('classifies Comlink worker error as worker_init_failure (first match wins)', () => {
      const result = classifyConversionError('Comlink worker failed to initialize', null);
      expect(result.type).toBe('general');
      // 'Comlink' matches worker-init-failure rule first (pattern: /failed\s*to\s*initiali[sz]e/)
      expect(result.phase).toBe('worker_init_failure');
    });
  });

  describe('video complexity fallback', () => {
    it('classifies overly complex video as memory error', () => {
      // Very high resolution * long duration * high fps = exceeds 500M pixel threshold
      const meta = {
        width: 3840,
        height: 2160,
        duration: 300,
        codec: 'h264',
        framerate: 60,
        bitrate: 50000000,
      };
      const result = classifyConversionError(
        'Some generic error that does not match any rule',
        meta
      );
      expect(result.type).toBe('memory');
      expect(result.suggestion).toContain('too complex');
      const short = classifyConversionError('Unexpected issue', meta, {
        format: 'webp',
        quality: 'medium',
        scale: 1,
        smartFrameSkip: 'off',
        trimStart: 299.5,
        trimEnd: 0,
      });
      expect(short.type).toBe('general');
    });
  });

  describe('fallback', () => {
    it('returns general error for unmatched messages', () => {
      const result = classifyConversionError('Something unexpected happened xyz123', null);
      expect(result.type).toBe('general');
      expect(result.phase).toBe('unknown');
      expect(result.suggestion).toContain('unexpected');
    });
  });

  describe('context fields', () => {
    it('includes original error message', () => {
      const result = classifyConversionError('timeout error', null);
      expect(result.originalError).toBe('timeout error');
    });

    it('includes timestamp', () => {
      const result = classifyConversionError('timeout error', null);
      expect(result.timestamp).toBe(1000);
    });

    it('includes conversion settings when provided', () => {
      const settings = {
        format: 'gif' as const,
        quality: 'high' as const,
        scale: 1.0 as const,
        smartFrameSkip: 'off' as const,
        trimStart: 0,
        trimEnd: 0,
      };
      const result = classifyConversionError('timeout error', null, settings);
      expect(result.conversionSettings).toEqual(settings);
    });

    it('no longer includes ffmpeg logs (removed)', () => {
      const result = classifyConversionError('timeout error', null);
      // ffmpegLogs field was removed — verify it's not present
      expect('ffmpegLogs' in result).toBe(false);
    });
  });
});
