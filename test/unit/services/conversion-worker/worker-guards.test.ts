// SPDX-License-Identifier: MIT
// Copyright (c) 2025-2026 PiesP

import { isWorkerRequest, isWorkerResponse } from '@services/conversion-worker/guards';
import { MAX_CODEC_DESCRIPTION_BYTES } from '@utils/constants';
import { describe, expect, it } from 'vite-plus/test';

describe('isWorkerRequest', () => {
  const validStart = {
    type: 'start',
    requestId: 'req-123',
    inputBuffer: new ArrayBuffer(4),
    config: {
      codec: 'h264',
      codedWidth: 1920,
      codedHeight: 1080,
    },
    options: {
      format: 'webp',
      quality: 'high',
      fps: 30,
      scale: 1.0,
      trimStart: 0,
      trimEnd: 0,
      maxFrames: 500,
      maxOutputBytes: 1024,
    },
  };

  it('accepts only bounded GIF document writer identities and positive completion receipts', () => {
    const documentGif = { operation: crypto.randomUUID(), generation: crypto.randomUUID() };
    const start = { ...validStart, documentGif, options: { ...validStart.options, format: 'gif' } };
    expect(isWorkerRequest(start)).toBe(true);
    expect(isWorkerRequest({ ...validStart, documentGif })).toBe(false);
    expect(isWorkerRequest({ ...start, documentGif: { ...documentGif, operation: '' } })).toBe(
      false
    );
    expect(isWorkerResponse({ type: 'persisted', requestId: 'r', bytes: 1 })).toBe(true);
    expect(isWorkerResponse({ type: 'persisted', requestId: 'r', bytes: 0 })).toBe(false);
  });

  it('accepts a validated manual frame rate and rejects impossible format and pressure choices', () => {
    const accepts = (options: Record<string, unknown>) =>
      isWorkerRequest({ ...validStart, options: { ...validStart.options, ...options } });
    expect(accepts({ manualFps: 60, memoryPressureTargetFps: 15 })).toBe(true);
    expect(accepts({ format: 'gif', manualFps: 15 })).toBe(true);
    expect(accepts({ format: 'gif', manualFps: 60 })).toBe(false);
    expect(accepts({ manualFps: '60' })).toBe(false);
    expect(accepts({ manualFps: 59.94 })).toBe(false);
    expect(accepts({ memoryPressureTargetFps: 15 })).toBe(false);
    expect(accepts({ manualFps: 60, memoryPressureTargetFps: 30 })).toBe(false);
  });

  const validAbort = {
    type: 'abort',
    requestId: 'req-456',
  };

  it('accepts valid start message', () => {
    expect(isWorkerRequest(validStart)).toBe(true);
  });

  it.each([0, 1, 2, 3, 10, 65535])('accepts playback count %i', (playCount) => {
    const request = { ...validStart, options: { ...validStart.options, playCount } };
    expect(isWorkerRequest(request)).toBe(true);
  });

  it.each([-1, 1.5, 65536, NaN, Infinity, null, '3'])('rejects playback count %s', (playCount) => {
    const request = { ...validStart, options: { ...validStart.options, playCount } };
    expect(isWorkerRequest(request)).toBe(false);
  });

  it('accepts every supported format, quality, and smart-frame-skip mode', () => {
    for (const format of ['gif', 'webp']) {
      for (const quality of ['low', 'medium', 'high']) {
        for (const smartFrameSkip of ['off', 'low', 'medium', 'high', 'adaptive']) {
          expect(
            isWorkerRequest({
              ...validStart,
              options: { ...validStart.options, format, quality, smartFrameSkip },
            })
          ).toBe(true);
        }
      }
    }
    expect(isWorkerRequest({ ...validStart, options: { ...validStart.options, scale: 0.6 } })).toBe(
      true
    );
  });

  it('rejects unknown and mistyped conversion choices', () => {
    for (const [field, values] of [
      ['format', ['avif', '', 123, null]],
      ['quality', ['ultra', '', 123, null]],
      ['smartFrameSkip', ['turbo', '', 123, null]],
    ] as const) {
      for (const value of values) {
        expect(
          isWorkerRequest({
            ...validStart,
            options: { ...validStart.options, [field]: value },
          })
        ).toBe(false);
      }
    }
  });

  it('accepts omitted optional modes and memory limits but rejects malformed values', () => {
    expect(isWorkerRequest(validStart)).toBe(true);
    expect(
      isWorkerRequest({
        ...validStart,
        options: { ...validStart.options, smartFrameSkip: undefined, maxMemoryMB: 256 },
      })
    ).toBe(true);
    for (const maxMemoryMB of [null, '256', 0, -1, NaN, Infinity]) {
      expect(
        isWorkerRequest({
          ...validStart,
          options: { ...validStart.options, maxMemoryMB },
        })
      ).toBe(false);
    }
  });

  it('accepts a Blob input without an ArrayBuffer', () => {
    const { inputBuffer: _, ...request } = validStart;
    expect(isWorkerRequest({ ...request, inputBlob: new Blob(['video']) })).toBe(true);
  });

  it('rejects ambiguous or malformed Blob inputs', () => {
    expect(isWorkerRequest({ ...validStart, inputBlob: new Blob(['video']) })).toBe(false);
    const { inputBuffer: _, ...request } = validStart;
    expect(isWorkerRequest({ ...request, inputBlob: { size: 4, type: 'video/mp4' } })).toBe(false);
    expect(isWorkerRequest({ ...request, inputBlob: null })).toBe(false);
  });

  it('accepts only a bounded selected-Blob index envelope', () => {
    const { inputBuffer: _, ...request } = validStart;
    const source = new Blob(['video']);
    const indexSnapshot = {
      version: 1,
      generation: 2,
      sourceSize: source.size,
      fingerprint: 'a'.repeat(64),
      bytes: new ArrayBuffer(96),
    };
    expect(isWorkerRequest({ ...request, inputBlob: source, indexSnapshot })).toBe(true);
    expect(isWorkerRequest({ ...validStart, indexSnapshot })).toBe(false);
    expect(
      isWorkerRequest({
        ...request,
        inputBlob: source,
        indexSnapshot: { ...indexSnapshot, sourceSize: source.size + 1 },
      })
    ).toBe(false);
    expect(
      isWorkerRequest({
        ...request,
        inputBlob: source,
        indexSnapshot: { ...indexSnapshot, bytes: new ArrayBuffer(8) },
      })
    ).toBe(false);
  });

  it('accepts valid abort message', () => {
    expect(isWorkerRequest(validAbort)).toBe(true);
  });

  it('accepts start message with optional duration/framerate', () => {
    const start = { ...validStart, duration: 10, framerate: 30 };
    expect(isWorkerRequest(start)).toBe(true);
  });

  it('rejects null', () => {
    expect(isWorkerRequest(null)).toBe(false);
  });

  it('rejects array', () => {
    expect(isWorkerRequest([validStart])).toBe(false);
  });

  it('rejects primitive (string)', () => {
    expect(isWorkerRequest('start')).toBe(false);
  });

  it('rejects primitive (number)', () => {
    expect(isWorkerRequest(42)).toBe(false);
  });

  it('rejects unknown discriminant', () => {
    expect(isWorkerRequest({ type: 'unknown', requestId: 'x' })).toBe(false);
  });

  it('rejects start without requestId', () => {
    const { requestId: _, ...withoutId } = validStart;
    expect(isWorkerRequest(withoutId)).toBe(false);
  });

  it('rejects start with empty requestId', () => {
    expect(isWorkerRequest({ ...validStart, requestId: '' })).toBe(false);
  });

  it('rejects start without inputBuffer', () => {
    const { inputBuffer: _, ...withoutBuf } = validStart;
    expect(isWorkerRequest(withoutBuf)).toBe(false);
  });

  it('rejects start with non-ArrayBuffer inputBuffer', () => {
    expect(isWorkerRequest({ ...validStart, inputBuffer: 'not-a-buffer' })).toBe(false);
  });

  it('rejects start with missing config', () => {
    const { config: _, ...withoutConfig } = validStart;
    expect(isWorkerRequest(withoutConfig)).toBe(false);
  });

  it('rejects start with invalid config (no codec)', () => {
    const { codec: _, ...configNoCodec } = validStart.config;
    expect(isWorkerRequest({ ...validStart, config: configNoCodec })).toBe(false);
  });

  it('rejects start with NaN codedWidth in config', () => {
    expect(
      isWorkerRequest({ ...validStart, config: { ...validStart.config, codedWidth: NaN } })
    ).toBe(false);
  });

  it('rejects start with zero codedHeight in config', () => {
    expect(
      isWorkerRequest({ ...validStart, config: { ...validStart.config, codedHeight: 0 } })
    ).toBe(false);
  });

  it('accepts only normalized quarter-turn rotation metadata', () => {
    expect(
      isWorkerRequest({ ...validStart, config: { ...validStart.config, rotation: 270 } })
    ).toBe(true);
    expect(isWorkerRequest({ ...validStart, config: { ...validStart.config, rotation: 45 } })).toBe(
      false
    );
  });

  it('accepts partial, empty, and explicit nullable decoder color metadata', () => {
    for (const colorSpace of [
      {},
      { fullRange: false },
      {
        primaries: 'bt709',
        transfer: 'iec61966-2-1',
        matrix: 'rgb',
        fullRange: null,
      },
    ]) {
      expect(isWorkerRequest({ ...validStart, config: { ...validStart.config, colorSpace } })).toBe(
        true
      );
    }
  });

  it('accepts every supported decoder color value and null for each optional field', () => {
    const accepted = {
      primaries: ['bt709', 'bt470bg', 'smpte170m', 'bt2020', 'smpte432', null],
      transfer: ['bt709', 'smpte170m', 'iec61966-2-1', 'linear', 'pq', 'hlg', null],
      matrix: ['rgb', 'bt709', 'bt470bg', 'smpte170m', 'bt2020-ncl', null],
      fullRange: [true, false, null],
    } as const;

    for (const [field, values] of Object.entries(accepted)) {
      for (const value of values) {
        expect(
          isWorkerRequest({
            ...validStart,
            config: { ...validStart.config, colorSpace: { [field]: value } },
          }),
          `${field}=${String(value)}`
        ).toBe(true);
      }
    }
  });

  it('rejects malformed or unreviewed decoder color metadata', () => {
    for (const colorSpace of [
      null,
      [],
      'bt709',
      { primaries: 'unknown' },
      { transfer: 'unknown' },
      { matrix: 'unknown' },
      { fullRange: 'false' },
      { fullRange: 0 },
      { fullRange: false, unexpected: true },
    ]) {
      expect(isWorkerRequest({ ...validStart, config: { ...validStart.config, colorSpace } })).toBe(
        false
      );
    }
  });

  it('accepts a bounded binary codec description', () => {
    const config = { ...validStart.config, description: new ArrayBuffer(32) };
    expect(isWorkerRequest({ ...validStart, config })).toBe(true);
  });

  it('rejects text or oversized codec descriptions', () => {
    expect(
      isWorkerRequest({ ...validStart, config: { ...validStart.config, description: '00' } })
    ).toBe(false);
    expect(
      isWorkerRequest({
        ...validStart,
        config: {
          ...validStart.config,
          description: new ArrayBuffer(MAX_CODEC_DESCRIPTION_BYTES + 1),
        },
      })
    ).toBe(false);
  });

  it('rejects start with NaN fps in options', () => {
    expect(isWorkerRequest({ ...validStart, options: { ...validStart.options, fps: NaN } })).toBe(
      false
    );
  });

  it('rejects start with Infinity scale in options', () => {
    expect(
      isWorkerRequest({ ...validStart, options: { ...validStart.options, scale: Infinity } })
    ).toBe(false);
  });

  it('rejects start with negative maxFrames in options', () => {
    expect(
      isWorkerRequest({ ...validStart, options: { ...validStart.options, maxFrames: -1 } })
    ).toBe(false);
  });

  it('rejects start with missing maxOutputBytes in options', () => {
    const { maxOutputBytes: _, ...withoutMaxOutputBytes } = validStart.options;
    expect(isWorkerRequest({ ...validStart, options: withoutMaxOutputBytes })).toBe(false);
  });

  it('rejects start with non-positive maxOutputBytes in options', () => {
    expect(
      isWorkerRequest({
        ...validStart,
        options: { ...validStart.options, maxOutputBytes: 0 },
      })
    ).toBe(false);
  });

  it('accepts fractional pressure cadence and integer explicit gaps only', () => {
    expect(
      isWorkerRequest({
        ...validStart,
        options: { ...validStart.options, memoryPressureCadenceRatio: 1.4, forceDecimation: 2 },
      })
    ).toBe(true);
    for (const invalid of [0, -1, NaN, Infinity, '1.4', null]) {
      expect(
        isWorkerRequest({
          ...validStart,
          options: { ...validStart.options, memoryPressureCadenceRatio: invalid },
        })
      ).toBe(false);
    }
    for (const invalid of [0, -1, 1.4, NaN, Infinity, '2', null]) {
      expect(
        isWorkerRequest({
          ...validStart,
          options: { ...validStart.options, forceDecimation: invalid },
        })
      ).toBe(false);
    }
  });

  it('rejects start with NaN duration', () => {
    expect(isWorkerRequest({ ...validStart, duration: NaN })).toBe(false);
  });

  it('rejects abort with missing requestId', () => {
    expect(isWorkerRequest({ type: 'abort' })).toBe(false);
  });
});

describe('isWorkerResponse', () => {
  const validProgress = {
    type: 'progress',
    requestId: 'req-123',
    phase: 'encoding',
    percent: 50,
    fps: 24,
    memoryMB: null,
    accountedMemoryMB: 256,
    consumedChunks: 30,
    decodedFrames: 28,
    selectedFrames: 10,
    encodedFrames: 9,
    etaSeconds: 10,
  };

  const validComplete = {
    type: 'complete',
    requestId: 'req-123',
    outputBuffer: new ArrayBuffer(4),
    durationMs: 5000,
  };

  const validProfile = {
    schemaVersion: 4,
    totalDurationMs: 5000,
    heapStartMB: null,
    heapEndMB: null,
    heapPeakMB: null,
    encoderRoute: 'gif-worker',
    stages: [
      {
        stage: 'demuxing',
        startMs: 0,
        endMs: 10,
        durationMs: 10,
        heapStartMB: null,
        heapEndMB: null,
        heapPeakMB: null,
        framesProcessed: null,
        fps: null,
      },
      {
        stage: 'transcoding',
        startMs: 10,
        endMs: 4000,
        durationMs: 3990,
        heapStartMB: null,
        heapEndMB: null,
        heapPeakMB: null,
        mode: 'streaming-decode-encode',
        attribution: 'combined',
        consumedChunks: 30,
        decodedFrames: 28,
        selectedFrames: 10,
        encodedFrames: 9,
        emittedFrames: 8,
        decodeFps: 7,
        encodeFps: 2,
        outputBytes: 1024,
        throughputMBps: 0.25,
      },
    ],
    operationTotals: {
      pixelCopy: { wallMs: 0, samples: 0 },
      motionFeatures: { wallMs: 0, samples: 0 },
      motionSignature: { wallMs: 0, samples: 0 },
      motionComparison: { wallMs: 0, samples: 0 },
      motionDecision: { wallMs: 0, samples: 0 },
      gifPixelPreparation: { wallMs: 0, samples: 0 },
      gifQuantization: { wallMs: 0, samples: 0 },
      gifPaletteMapping: { wallMs: 0, samples: 0 },
      gifRetainedIndexMapping: { wallMs: 0, samples: 0 },
      gifFrameWrite: { wallMs: 0, samples: 0 },
      gifRetainedFrameWrite: { wallMs: 0, samples: 0 },
      webpEncoding: { wallMs: 0, samples: 0 },
      encoderQueueWait: { wallMs: 0, samples: 0 },
      webpMuxing: { wallMs: 0, samples: 0 },
      muxFinalization: { wallMs: 0, samples: 0 },
      outputCopy: { wallMs: 0, samples: 0 },
    },
    copyPathCounts: { RGBX: 0, RGBA: 0, BGRA: 0, BGRX: 0, canvas: 0, unknown: 0 },
    stageWallTimePct: { demuxing: 0.2, transcoding: 79.8, finalizing: 0 },
    dominantStage: 'transcoding',
    summary: '[5000ms total]',
  };

  const validError = {
    type: 'error',
    requestId: 'req-123',
    message: 'Something went wrong',
    code: 'DECODE_ERROR',
  };

  const validLog = {
    type: 'log',
    requestId: '',
    level: 'info',
    category: 'general',
    message: 'Worker initialized',
  };

  const validReady = { type: 'ready', requestId: '' };

  it('accepts only an instance-scoped readiness control message', () => {
    expect(isWorkerResponse(validReady)).toBe(true);
    expect(isWorkerResponse({ ...validReady, requestId: 'req-123' })).toBe(false);
    expect(isWorkerResponse({ type: 'ready' })).toBe(false);
    expect(isWorkerResponse({ ...validReady, message: 'Worker initialized' })).toBe(false);
  });

  it('accepts valid progress message', () => {
    expect(isWorkerResponse(validProgress)).toBe(true);
    expect(isWorkerResponse({ ...validProgress, etaSeconds: null })).toBe(true);
    expect(
      isWorkerResponse({
        ...validProgress,
        gifRetainedMappedFrames: 9,
        gifRetainedImageDataWrites: 12,
        gifRetainedWasmCapacityBytes: 65_536,
        gifPooledWasmCapacityBytes: 131_072,
      })
    ).toBe(true);
  });

  it('rejects invalid progress phases, bounds, and optional counts', () => {
    expect(isWorkerResponse({ ...validProgress, phase: 'uploading' })).toBe(false);
    expect(isWorkerResponse({ ...validProgress, percent: -1 })).toBe(false);
    expect(isWorkerResponse({ ...validProgress, percent: 101 })).toBe(false);
    expect(isWorkerResponse({ ...validProgress, etaSeconds: -1 })).toBe(false);
    expect(isWorkerResponse({ ...validProgress, accountedMemoryMB: Number.NaN })).toBe(false);
    expect(isWorkerResponse({ ...validProgress, decodedFrames: 2.5 })).toBe(false);
    expect(isWorkerResponse({ ...validProgress, emittedFrames: -1 })).toBe(false);
    expect(isWorkerResponse({ ...validProgress, elapsedMs: Number.POSITIVE_INFINITY })).toBe(false);
    for (const key of [
      'gifRetainedMappedFrames',
      'gifRetainedImageDataWrites',
      'gifRetainedWasmCapacityBytes',
      'gifPooledWasmCapacityBytes',
    ]) {
      for (const invalid of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
        expect(isWorkerResponse({ ...validProgress, [key]: invalid })).toBe(false);
      }
    }
    expect(
      isWorkerResponse({ ...validProgress, gifRetainedWasmCapacityBytes: 512 * 1024 * 1024 + 1 })
    ).toBe(false);
  });

  it('accepts valid complete message', () => {
    expect(isWorkerResponse(validComplete)).toBe(true);
  });

  it('accepts a complete message with a valid profile', () => {
    expect(isWorkerResponse({ ...validComplete, profile: validProfile })).toBe(true);
  });

  it('accepts valid error message', () => {
    expect(isWorkerResponse(validError)).toBe(true);
  });

  it.each(['load', 'abi', 'parse', 'conversion'] as const)(
    'accepts a checked owned demux %s failure with its decoder code',
    (demuxFailureKind) => {
      expect(isWorkerResponse({ ...validError, code: 'DECODER_ERROR', demuxFailureKind })).toBe(
        true
      );
    }
  );

  it('accepts a checked owned demux resource failure with its memory code', () => {
    expect(
      isWorkerResponse({ ...validError, code: 'OUT_OF_MEMORY', demuxFailureKind: 'resource' })
    ).toBe(true);
  });

  it.each([null, 1, [], 'unknown', 'RESOURCE'])(
    'rejects a malformed owned demux failure kind: %s',
    (demuxFailureKind) => {
      expect(isWorkerResponse({ ...validError, code: 'DECODER_ERROR', demuxFailureKind })).toBe(
        false
      );
    }
  );

  it('rejects a failure kind paired with another terminal category', () => {
    expect(isWorkerResponse({ ...validError, code: 'CANCELLED', demuxFailureKind: 'parse' })).toBe(
      false
    );
    expect(
      isWorkerResponse({ ...validError, code: 'DECODER_ERROR', demuxFailureKind: 'resource' })
    ).toBe(false);
  });

  it.each([
    ['resource', 'OUT_OF_MEMORY'],
    ['partition-limit', 'ENCODER_ERROR'],
    ['output-limit', 'OUTPUT_BYTE_LIMIT'],
    ['trap', 'ENCODER_ERROR'],
  ])('accepts owned VP8 %s with compatible public code', (ownedVp8FailureKind, code) => {
    expect(isWorkerResponse({ ...validError, code, ownedVp8FailureKind })).toBe(true);
  });

  it.each([
    { code: 'OUT_OF_MEMORY', ownedVp8FailureKind: 'partition-limit' },
    { code: 'ENCODER_ERROR', ownedVp8FailureKind: 'resource' },
    { code: 'CANCELLED', ownedVp8FailureKind: 'cancelled' },
    { code: 'ENCODER_ERROR', ownedVp8FailureKind: 'toString' },
    { code: 'ENCODER_ERROR', ownedVp8FailureKind: 1 },
    { code: 'ENCODER_ERROR', ownedVp8FailureKind: null },
    { code: 'OUT_OF_MEMORY', ownedVp8FailureKind: 'resource', demuxFailureKind: 'resource' },
  ])('rejects an incompatible or malformed owned VP8 diagnostic %j', (fields) => {
    expect(isWorkerResponse({ ...validError, ...fields })).toBe(false);
  });

  it('accepts valid log message', () => {
    expect(isWorkerResponse(validLog)).toBe(true);
  });

  it('rejects unbounded or unknown worker log fields', () => {
    expect(isWorkerResponse({ ...validLog, level: 'INFO' })).toBe(false);
    expect(isWorkerResponse({ ...validLog, category: 'network' })).toBe(false);
    expect(isWorkerResponse({ ...validLog, requestId: 'x'.repeat(65) })).toBe(false);
    expect(isWorkerResponse({ ...validLog, message: '' })).toBe(false);
    expect(isWorkerResponse({ ...validLog, message: 'x'.repeat(513) })).toBe(false);
  });

  it('rejects null', () => {
    expect(isWorkerResponse(null)).toBe(false);
  });

  it('rejects array', () => {
    expect(isWorkerResponse([validProgress])).toBe(false);
  });

  it('rejects primitive', () => {
    expect(isWorkerResponse('complete')).toBe(false);
  });

  it('rejects unknown discriminant', () => {
    expect(isWorkerResponse({ type: 'unknown' })).toBe(false);
  });

  it('rejects progress without requestId', () => {
    const { requestId: _, ...withoutId } = validProgress;
    expect(isWorkerResponse(withoutId)).toBe(false);
  });

  it('rejects progress with NaN percent', () => {
    expect(isWorkerResponse({ ...validProgress, percent: NaN })).toBe(false);
  });

  it('rejects progress with Infinity fps', () => {
    expect(isWorkerResponse({ ...validProgress, fps: Infinity })).toBe(false);
  });

  it('rejects complete without outputBuffer', () => {
    const { outputBuffer: _, ...withoutBuf } = validComplete;
    expect(isWorkerResponse(withoutBuf)).toBe(false);
  });

  it('accepts immutable GIF output and rejects other non-buffer completions', () => {
    expect(isWorkerResponse({ ...validComplete, outputBuffer: 'not-a-buffer' })).toBe(false);
    expect(isWorkerResponse({ ...validComplete, outputBuffer: new Blob(['GIF89a']) })).toBe(false);
    const gif = new Blob(['GIF89a'], { type: 'image/gif' });
    expect(isWorkerResponse({ ...validComplete, outputBuffer: gif })).toBe(true);
  });

  it('rejects a malformed profile at the Worker boundary', () => {
    expect(
      isWorkerResponse({
        ...validComplete,
        profile: { ...validProfile, totalDurationMs: Number.NaN },
      })
    ).toBe(false);
    expect(
      isWorkerResponse({
        ...validComplete,
        profile: { ...validProfile, stages: [{ stage: 'unknown' }] },
      })
    ).toBe(false);
    expect(
      isWorkerResponse({
        ...validComplete,
        profile: { ...validProfile, schemaVersion: 1 },
      })
    ).toBe(false);
    expect(
      isWorkerResponse({
        ...validComplete,
        profile: { ...validProfile, dominantStage: 'decoding' },
      })
    ).toBe(false);
    expect(
      isWorkerResponse({
        ...validComplete,
        profile: { ...validProfile, encoderRoute: 'webp-unknown' },
      })
    ).toBe(false);
    expect(
      isWorkerResponse({
        ...validComplete,
        profile: { ...validProfile, heapPeakMB: Number.NaN },
      })
    ).toBe(false);
    expect(
      isWorkerResponse({
        ...validComplete,
        profile: {
          ...validProfile,
          stages: [validProfile.stages[0], { ...validProfile.stages[1], consumedChunks: 2.5 }],
        },
      })
    ).toBe(false);
    expect(
      isWorkerResponse({
        ...validComplete,
        profile: {
          ...validProfile,
          stages: [validProfile.stages[0], { ...validProfile.stages[1], outputBytes: -1 }],
        },
      })
    ).toBe(false);
    expect(
      isWorkerResponse({
        ...validComplete,
        profile: {
          ...validProfile,
          operationTotals: {
            ...validProfile.operationTotals,
            pixelCopy: { wallMs: 1, samples: 0.5 },
          },
        },
      })
    ).toBe(false);
    expect(
      isWorkerResponse({
        ...validComplete,
        profile: {
          ...validProfile,
          operationTotals: { pixelCopy: { wallMs: 1, samples: 1 } },
        },
      })
    ).toBe(false);
    expect(
      isWorkerResponse({
        ...validComplete,
        profile: {
          ...validProfile,
          copyPathCounts: { ...validProfile.copyPathCounts, canvas: -1 },
        },
      })
    ).toBe(false);
  });

  it('rejects error without message', () => {
    const { message: _, ...withoutMsg } = validError;
    expect(isWorkerResponse(withoutMsg)).toBe(false);
  });

  it('rejects error with empty code', () => {
    expect(isWorkerResponse({ ...validError, code: '' })).toBe(false);
  });
});
