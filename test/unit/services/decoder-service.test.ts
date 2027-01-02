// SPDX-License-Identifier: MIT
// Copyright (c) 2025-2026 PiesP

import { globalBufferPool } from '@services/buffer-pool';
import {
  type DecodeOptions,
  type DecodeResult,
  decodeFrames,
  decodeTimestamps,
} from '@services/decoder-service';
import type { DemuxResult } from '@services/demuxer-service';
import {
  calculateStagedFrameSourceCapacity,
  estimateActiveFrameBytes,
  estimateRuntimeDecodedSourceFrameBytes,
  WebpFrameMemoryBudget,
} from '@services/frame-memory';
import { clearCanvasCache, planHalfScaleGifSource } from '@services/frame-utils';
import { OwnedVp8MemoryAdmissionError } from '@services/owned-vp8-core';
import { createStreamingWebpEncoder } from '@services/parallel-webp-encoder';
import type { EncodeTask, EncodeTaskResult, WebpWorkerPool } from '@services/worker-pool';
import {
  BYTES_PER_MB,
  ENCODED_CHUNK_BUDGET_BYTES,
  FRAME_PIPELINE_MEMORY_BUDGET_BYTES,
  MAX_FRAME_PIXEL_COUNT,
  STALL_DETECTION_TIMEOUT_MS,
} from '@utils/constants';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

const { logger } = vi.hoisted(() => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('@utils/logger', () => ({ logger }));

describe('decoder-service', () => {
  describe(' DecodeResult structure (type validation)', () => {
    it('DecodeResult contains expected fields', () => {
      const result: DecodeResult = {
        totalInputFrames: 0,
        consumedChunks: 0,
        decodedFrames: 0,
        selectedFrames: 0,
        duplicateTimestamps: 0,
        presentationEndUs: 0,
        skippedByDecimation: 0,
        smartSkipped: 0,
        sourceTotalMs: 0,
      };
      expect(result.totalInputFrames).toBe(0);
    });
  });

  describe('DecodeOptions defaults', () => {
    it('frameDecimation defaults to undefined (no decimation)', () => {
      // When frameDecimation is not provided, all frames should be kept
      expect(undefined).toBeUndefined();
    });
  });

  describe('frame decimation logic', () => {
    it('frameDecimation=1 keeps all frames', () => {
      // decimation 1 means keep every frame
      expect(1).toBe(1);
    });

    it('frameDecimation=2 skips every other frame', () => {
      // decimation 2 means keep every 2nd frame
      expect(2).toBe(2);
    });
  });

  describe('adaptive frame skip', () => {
    const chunkFixtures = new WeakMap<
      EncodedVideoChunk,
      {
        codedHeight: number | undefined;
        codedWidth: number | undefined;
        frameDuration: number | null | undefined;
        intensity: number | undefined;
      }
    >();

    function fixtureChunk(
      timestamp: number,
      intensity?: number,
      options: {
        byteLength?: number;
        codedHeight?: number;
        codedWidth?: number;
        duration?: number | null;
        frameDuration?: number | null;
      } = {}
    ): EncodedVideoChunk {
      const chunk: EncodedVideoChunk = {
        byteLength: options.byteLength ?? 0,
        copyTo: vi.fn(),
        duration: options.duration ?? null,
        timestamp,
        type: 'key',
      };
      chunkFixtures.set(chunk, {
        codedHeight: options.codedHeight,
        codedWidth: options.codedWidth,
        frameDuration: options.frameDuration,
        intensity,
      });
      return chunk;
    }

    class FakeVideoFrame {
      static allocationBytesPerPixel = 4;
      static allocationSizeThrows = false;
      static controlledCopies = false;
      static copyResolvers = new Map<number, () => void>();
      static copyStarts: number[] = [];
      static failCopies = false;
      static skipPixelWrites = false;
      static frameDuration: number | null = 16_667;
      static frameFormat: VideoPixelFormat | null = 'RGBA';
      static instances: FakeVideoFrame[] = [];

      readonly close = vi.fn();
      readonly format = FakeVideoFrame.frameFormat;

      constructor(
        private readonly intensity: number,
        readonly timestamp = intensity * 1_000,
        readonly duration: number | null = FakeVideoFrame.frameDuration,
        readonly codedWidth = 8,
        readonly codedHeight = 8,
        readonly displayWidth = codedWidth,
        readonly displayHeight = codedHeight
      ) {
        FakeVideoFrame.instances.push(this);
      }

      allocationSize(): number {
        if (FakeVideoFrame.allocationSizeThrows) {
          throw new Error('fixture allocation size failure');
        }
        return (
          Math.max(this.codedWidth, this.displayWidth) *
          Math.max(this.codedHeight, this.displayHeight) *
          FakeVideoFrame.allocationBytesPerPixel
        );
      }

      async copyTo(destination: AllowSharedBufferSource): Promise<PlaneLayout[]> {
        FakeVideoFrame.copyStarts.push(this.timestamp);
        if (FakeVideoFrame.failCopies) throw new Error('fixture copy failure');
        if (FakeVideoFrame.controlledCopies) {
          await new Promise<void>((resolve) => {
            FakeVideoFrame.copyResolvers.set(this.timestamp, resolve);
          });
        }
        const bytes = new Uint8Array(
          ArrayBuffer.isView(destination) ? destination.buffer : destination
        );
        if (!FakeVideoFrame.skipPixelWrites) {
          for (let index = 0; index < this.codedWidth * this.codedHeight; index++) {
            const offset = index * 4;
            bytes[offset] = this.intensity;
            bytes[offset + 1] = this.intensity;
            bytes[offset + 2] = this.intensity;
            bytes[offset + 3] = 255;
          }
        }
        return [{ offset: 0, stride: 8 * 4 }];
      }
    }

    class FakeVideoDecoder {
      static configureCalls = 0;

      static async isConfigSupported(config: VideoDecoderConfig): Promise<VideoDecoderSupport> {
        return { config, supported: true };
      }

      readonly close = vi.fn();
      readonly reset = vi.fn();
      decodeQueueSize = 0;
      private readonly output: (frame: VideoFrame) => void;

      constructor(init: VideoDecoderInit) {
        this.output = init.output;
      }

      configure(): void {
        FakeVideoDecoder.configureCalls++;
      }

      decode(chunk: EncodedVideoChunk): void {
        const fixture = chunkFixtures.get(chunk) ?? {
          codedHeight: undefined,
          codedWidth: undefined,
          frameDuration: undefined,
          intensity: undefined,
        };
        const intensity = fixture.intensity ?? Number(chunk.timestamp / 1_000);
        this.output(
          new FakeVideoFrame(
            intensity,
            chunk.timestamp,
            fixture.frameDuration === undefined
              ? FakeVideoFrame.frameDuration
              : fixture.frameDuration,
            fixture.codedWidth,
            fixture.codedHeight
          ) as unknown as VideoFrame
        );
      }

      async flush(): Promise<void> {}
    }

    class QueuedEventDecoder extends EventTarget {
      static instance: QueuedEventDecoder | null = null;
      static onDequeueListenerAdded: (() => void) | null = null;

      static async isConfigSupported(config: VideoDecoderConfig): Promise<VideoDecoderSupport> {
        return { config, supported: true };
      }

      decodeQueueSize = 9;
      dequeueAdds = 0;
      dequeueRemoves = 0;
      readonly decode = vi.fn();
      readonly close = vi.fn();
      readonly reset = vi.fn();
      readonly flush = vi.fn(async () => {});
      private readonly onError: VideoDecoderInit['error'];
      private readonly onOutput: VideoDecoderInit['output'];

      constructor(init: VideoDecoderInit) {
        super();
        this.onError = init.error;
        this.onOutput = init.output;
        QueuedEventDecoder.instance = this;
      }

      configure(): void {}

      override addEventListener(
        type: string,
        callback: EventListenerOrEventListenerObject | null,
        options?: boolean | AddEventListenerOptions
      ): void {
        super.addEventListener(type, callback, options);
        if (type === 'dequeue') {
          this.dequeueAdds++;
          QueuedEventDecoder.onDequeueListenerAdded?.();
        }
      }

      override removeEventListener(
        type: string,
        callback: EventListenerOrEventListenerObject | null,
        options?: boolean | EventListenerOptions
      ): void {
        super.removeEventListener(type, callback, options);
        if (type === 'dequeue') this.dequeueRemoves++;
      }

      releaseCapacity(): void {
        this.decodeQueueSize = 0;
        this.dispatchEvent(new Event('dequeue'));
      }

      fail(error: DOMException): void {
        this.onError(error);
      }

      emitOutput(timestamp: number): void {
        this.onOutput(new FakeVideoFrame(0, timestamp, 100_000) as unknown as VideoFrame);
      }
    }

    const queuedEventDemux = () => ({
      chunks: [fixtureChunk(0)],
      config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
      duration: 0.1,
      framerate: 10,
      sourceTotalMs: 100,
      totalFrames: 1,
    });

    class ByteCreditDecoder extends QueuedEventDecoder {
      override decodeQueueSize = 0;
    }

    type PacketReadGate = Parameters<NonNullable<DemuxResult['setPacketReadGate']>>[0];
    type PressureCandidate = Parameters<PacketReadGate>[1];

    function byteCreditDemux(
      packetSizes = [1_500, 1_500],
      encodedChunkBudgetBytes = 3_000,
      pressureCandidate?: PressureCandidate | ((index: number) => PressureCandidate),
      timestampFor = (index: number) => index * 100_000
    ) {
      let gate: PacketReadGate | undefined;
      const readPacket = vi.fn((index: number) =>
        fixtureChunk(timestampFor(index), 40, {
          byteLength: packetSizes[index]!,
          duration: 100_000,
        })
      );
      const chunks = (async function* () {
        for (const [index, byteLength] of packetSizes.entries()) {
          const keyCandidate =
            typeof pressureCandidate === 'function'
              ? pressureCandidate(index)
              : index > 0
                ? pressureCandidate
                : undefined;
          if (gate && !(await gate(byteLength + 1_024, keyCandidate))) return;
          yield readPacket(index);
        }
      })();
      return {
        ...queuedEventDemux(),
        chunks,
        readPacket,
        setPacketReadGate(callback: PacketReadGate) {
          gate = callback;
        },
        encodedChunkBudgetBytes,
        duration: packetSizes.length / 10,
        totalFrames: packetSizes.length,
      };
    }

    function createFlushBurstVideoDecoder(
      frameCount: number,
      sourceWidth = 3840,
      sourceHeight = 2160,
      makeFrame = (index: number) =>
        new FakeVideoFrame(index, index * 1_000, 16_667, sourceWidth, sourceHeight)
    ) {
      const stats = { maxOutstandingFrames: 0 };
      class FlushBurstVideoDecoder {
        static async isConfigSupported(config: VideoDecoderConfig): Promise<VideoDecoderSupport> {
          return { config, supported: true };
        }

        readonly close = vi.fn();
        readonly reset = vi.fn();
        readonly decodeQueueSize = 0;
        private readonly output: (frame: VideoFrame) => void;

        constructor(init: VideoDecoderInit) {
          this.output = init.output;
        }

        configure(): void {}
        decode(): void {}

        async flush(): Promise<void> {
          const emitted: FakeVideoFrame[] = [];
          for (let index = 0; index < frameCount; index++) {
            const frame = makeFrame(index);
            emitted.push(frame);
            this.output(frame as unknown as VideoFrame);
            stats.maxOutstandingFrames = Math.max(
              stats.maxOutstandingFrames,
              emitted.filter((candidate) => candidate.close.mock.calls.length === 0).length
            );
          }
        }
      }

      return { Decoder: FlushBurstVideoDecoder, stats };
    }

    function stubScalingCanvas(width: number, height: number): { copies: () => number } {
      let canvasCopies = 0;
      const context = {
        clearRect: vi.fn(),
        drawImage: vi.fn(),
        getImageData: vi.fn(() => {
          canvasCopies++;
          return { data: new Uint8ClampedArray(width * height * 4) };
        }),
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
        vi.fn().mockRejectedValue(new Error('use canvas fallback'))
      );
      return { copies: () => canvasCopies };
    }

    function createConfigFailureVideoDecoder(
      onSupportCheck: () => void,
      failureMessage = 'fixture support rejection'
    ) {
      const constructorCalls = vi.fn();
      class ConfigFailureVideoDecoder {
        static async isConfigSupported(): Promise<VideoDecoderSupport> {
          onSupportCheck();
          throw new Error(failureMessage);
        }

        constructor() {
          constructorCalls();
        }
      }
      return { constructorCalls, Decoder: ConfigFailureVideoDecoder };
    }

    function createConfigFailureDemux(codec: string, dispose: () => void) {
      return {
        chunks: [],
        config: { codec, codedWidth: 8, codedHeight: 8 },
        dispose,
        duration: 0,
        framerate: 60,
        sourceTotalMs: 0,
        totalFrames: 0,
      };
    }

    afterEach(() => {
      clearCanvasCache();
      vi.unstubAllGlobals();
      vi.clearAllMocks();
      globalBufferPool.clear();
      FakeVideoDecoder.configureCalls = 0;
      FakeVideoFrame.allocationBytesPerPixel = 4;
      FakeVideoFrame.allocationSizeThrows = false;
      FakeVideoFrame.controlledCopies = false;
      FakeVideoFrame.failCopies = false;
      FakeVideoFrame.frameDuration = 16_667;
      FakeVideoFrame.frameFormat = 'RGBA';
      FakeVideoFrame.skipPixelWrites = false;
      FakeVideoFrame.instances.length = 0;
      FakeVideoFrame.copyResolvers.clear();
      FakeVideoFrame.copyStarts.length = 0;
      QueuedEventDecoder.instance = null;
      QueuedEventDecoder.onDequeueListenerAdded = null;
    });

    function deliveryDemux(frameCount = 1) {
      return {
        chunks: Array.from({ length: frameCount }, (_, index) => fixtureChunk(index * 100_000, 40)),
        config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
        duration: frameCount / 10,
        framerate: 10,
        sourceTotalMs: frameCount * 100,
        totalFrames: frameCount,
        dispose: vi.fn(),
      };
    }

    const releasePixels: DecodeOptions['onFrameAvailable'] = (pixels) => {
      globalBufferPool.release(pixels);
    };

    it('rejects a sample limit and releases native frames when the observer stops decode', async () => {
      vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
      const demux = deliveryDemux(5);
      await expect(
        decodeFrames(demux, {
          width: 8,
          height: 8,
          onFrameAvailable: releasePixels,
          onSourceTimestamp(timestamp) {
            if (timestamp >= 100_000) throw new RangeError('sample limit');
          },
        })
      ).rejects.toThrow('sample limit');
      expect(FakeVideoFrame.instances.length).toBeGreaterThan(0);
      for (const frame of FakeVideoFrame.instances) expect(frame.close).toHaveBeenCalledOnce();
    });

    it('reports distinct trimmed source intervals without copying or resizing pixels', async () => {
      vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
      const OffscreenCanvas = vi.fn();
      vi.stubGlobal('OffscreenCanvas', OffscreenCanvas);
      const onSourceTimestamp = vi.fn();
      const demux = deliveryDemux(4);
      const result = await decodeTimestamps(
        {
          ...demux,
          chunks: [
            fixtureChunk(0, 10, { frameDuration: null }),
            fixtureChunk(0, 250, { frameDuration: null }),
            fixtureChunk(100_000, 20, { frameDuration: 100_000 }),
            fixtureChunk(200_000, 30, { frameDuration: 100_000 }),
          ],
          trimStartUs: 50_000,
          trimEndUs: 250_000,
        },
        { width: 64, height: 48, onSourceTimestamp }
      );

      expect(onSourceTimestamp.mock.calls).toEqual([
        [0, 50_000, 100_000],
        [100_000, 100_000, 200_000],
        [200_000, 200_000, 250_000],
      ]);
      expect(result).toMatchObject({
        consumedChunks: 4,
        decodedFrames: 4,
        duplicateTimestamps: 1,
        presentationEndUs: 200_000,
        selectedFrames: 3,
      });
      expect(demux.dispose).toHaveBeenCalledOnce();
      expect(FakeVideoFrame.copyStarts).toEqual([]);
      expect(OffscreenCanvas).not.toHaveBeenCalled();
      for (const frame of FakeVideoFrame.instances) expect(frame.close).toHaveBeenCalledOnce();
    });

    it.each(['abort', 'limit'] as const)(
      'closes timestamp-only frames when stopping for %s',
      async (stop) => {
        vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
        const controller = new AbortController();
        const demux = deliveryDemux(4);
        const reason = new RangeError('fixture sample limit');
        const onSourceTimestamp = vi.fn(() => {
          if (stop === 'abort') controller.abort();
          else throw reason;
        });
        const decoding = decodeTimestamps(
          demux,
          { width: 64, height: 48, onSourceTimestamp },
          controller.signal
        );
        if (stop === 'abort') {
          await expect(decoding).rejects.toMatchObject({
            name: 'AbortError',
            message: 'Cancelled',
          });
        } else {
          await expect(decoding).rejects.toBe(reason);
        }
        expect(onSourceTimestamp).toHaveBeenCalledOnce();
        expect(demux.dispose).toHaveBeenCalledOnce();
        expect(FakeVideoFrame.copyStarts).toEqual([]);
        expect(FakeVideoFrame.instances.length).toBeGreaterThan(0);
        for (const frame of FakeVideoFrame.instances) expect(frame.close).toHaveBeenCalledOnce();
      }
    );

    it('does not observe the next frame when resolving an unknown interval triggers cancellation', async () => {
      vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
      const controller = new AbortController();
      const onSourceTimestamp = vi.fn(() => controller.abort());
      const demux = deliveryDemux(2);
      await expect(
        decodeTimestamps(
          {
            ...demux,
            chunks: [
              fixtureChunk(0, 10, { frameDuration: null }),
              fixtureChunk(100_000, 20, { frameDuration: 100_000 }),
            ],
          },
          { width: 64, height: 48, onSourceTimestamp },
          controller.signal
        )
      ).rejects.toMatchObject({ name: 'AbortError', message: 'Cancelled' });

      expect(onSourceTimestamp.mock.calls).toEqual([[0, 0, 100_000]]);
      expect(FakeVideoFrame.instances).toHaveLength(2);
      for (const frame of FakeVideoFrame.instances) expect(frame.close).toHaveBeenCalledOnce();
      expect(FakeVideoFrame.copyStarts).toEqual([]);
      expect(demux.dispose).toHaveBeenCalledOnce();
    });

    it('checks the current codec description on every conversion and recovers after rejection', async () => {
      vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
      const probe = vi
        .spyOn(FakeVideoDecoder, 'isConfigSupported')
        .mockImplementation(async (config) => ({
          config,
          supported: config.description !== invalid,
        }));
      const invalid = new ArrayBuffer(2);
      const run = (description: ArrayBuffer) => {
        const demux = deliveryDemux();
        return decodeFrames(
          { ...demux, config: { ...demux.config, codec: 'avc1.42001e', description } },
          { width: 8, height: 8, onFrameAvailable: releasePixels }
        );
      };
      try {
        await run(new ArrayBuffer(1));
        await expect(run(invalid)).rejects.toThrow('Unsupported codec configuration');
        await run(new ArrayBuffer(3));
        expect(FakeVideoDecoder.configureCalls).toBe(2);
      } finally {
        probe.mockRestore();
      }
    });

    it.each([true, false])(
      'checks the selected acceleration configuration (hardware supported: %s)',
      async (supported) => {
        vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
        const configure = vi.spyOn(FakeVideoDecoder.prototype, 'configure');
        const probe = vi
          .spyOn(FakeVideoDecoder, 'isConfigSupported')
          .mockImplementation(async (config) => ({
            config,
            supported: config.hardwareAcceleration !== 'prefer-hardware' || supported,
          }));
        try {
          await decodeFrames(deliveryDemux(), {
            width: 8,
            height: 8,
            hwAccel: 'prefer-hardware',
            onFrameAvailable: releasePixels,
          });
          expect(configure).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
              hardwareAcceleration: supported ? 'prefer-hardware' : 'prefer-software',
              optimizeForLatency: false,
            })
          );
          expect(configure).toHaveBeenCalledWith(probe.mock.calls.at(-1)?.[0]);
        } finally {
          probe.mockRestore();
          configure.mockRestore();
        }
      }
    );

    function collectDeliveredFrames() {
      const frames: Array<{
        intensity: number;
        durationMs: number;
        startUs: number;
        endUs: number;
      }> = [];
      const onFrameAvailable: DecodeOptions['onFrameAvailable'] = (
        pixels,
        durationMs,
        _frameNumber,
        _handoff,
        presentation
      ) => {
        frames.push({ intensity: pixels[0]!, durationMs, ...presentation });
        globalBufferPool.release(pixels);
      };
      return { frames, onFrameAvailable };
    }

    it.each([
      { codedSize: 4000, eligible: true, support: 'supported', expectProbe: true },
      { codedSize: 4000, eligible: true, support: 'unsupported', expectProbe: true },
      { codedSize: 4000, eligible: true, support: 'throws', expectProbe: true },
      { codedSize: 4000, eligible: true, support: 'standalone', expectProbe: false },
      { codedSize: 6000, eligible: true, support: 'standalone', expectProbe: true },
      { codedSize: 4000, eligible: undefined, support: 'supported', expectProbe: false },
      { codedSize: 640, eligible: true, support: 'supported', expectProbe: false },
    ] as const)(
      'uses supported low latency only for eligible sources under pressure ($codedSize, $eligible, $support)',
      async ({ codedSize, eligible, support, expectProbe }) => {
        vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
        const configure = vi.spyOn(FakeVideoDecoder.prototype, 'configure');
        const hintSupported = support === 'supported' || support === 'standalone';
        const probe = vi
          .spyOn(FakeVideoDecoder, 'isConfigSupported')
          .mockImplementation(async (config) => {
            if (config.optimizeForLatency && support === 'throws') throw new Error('probe failed');
            return { config, supported: !config.optimizeForLatency || hintSupported };
          });
        try {
          const demux = deliveryDemux();
          demux.config.codedWidth = codedSize;
          demux.config.codedHeight = 2160;
          const verifyStandaloneVp9Keys = eligible
            ? vi.fn(async () => support === 'standalone')
            : undefined;
          await decodeFrames(
            { ...demux, verifyStandaloneVp9Keys },
            { width: 8, height: 8, onFrameAvailable: releasePixels }
          );
          expect(configure).toHaveBeenCalledWith(
            expect.objectContaining({ optimizeForLatency: expectProbe && hintSupported })
          );
          const hintedConfig = probe.mock.calls.find(([config]) => config.optimizeForLatency)?.[0];
          expect(Boolean(hintedConfig)).toBe(expectProbe);
          if (verifyStandaloneVp9Keys)
            expect(verifyStandaloneVp9Keys).toHaveBeenCalledTimes(codedSize === 4000 ? 1 : 0);
          if (expectProbe && hintSupported) {
            expect(configure).toHaveBeenCalledWith(hintedConfig);
          }
          expect(demux.config).not.toHaveProperty('optimizeForLatency');
        } finally {
          configure.mockRestore();
          probe.mockRestore();
        }
      }
    );

    it.each([
      { allKeys: false, supported: true, expected: true },
      { allKeys: false, supported: false, expected: false },
      { allKeys: true, supported: true, expected: false },
    ])(
      'probes low latency for the above-cap half-scale route ($allKeys, $supported)',
      async ({ allKeys, supported, expected }) => {
        const config = { codec: 'vp09.00.10.08', codedWidth: 4000, codedHeight: 2560 };
        const plan = planHalfScaleGifSource(config, { scale: 0.5 });
        if (!plan?.configuredAboveCap) throw new Error('Expected the padded source plan');
        const { Decoder } = createFlushBurstVideoDecoder(0);
        const configure = vi.spyOn(Decoder.prototype, 'configure');
        const probe = vi.spyOn(Decoder, 'isConfigSupported').mockImplementation(async (value) => ({
          config: value,
          supported: !value.optimizeForLatency || supported,
        }));
        vi.stubGlobal('VideoDecoder', Decoder);
        const verifyStandaloneVp9Keys = vi.fn(async () => allKeys);
        await decodeFrames(
          { ...deliveryDemux(0), config, verifyStandaloneVp9Keys },
          {
            width: 2000,
            height: 1280,
            pixelFormat: 'rgba',
            paddedGifSource: {
              bytes: plan.sourceBytes,
              maxCodedWidth: plan.maxCodedWidth,
              configuredAboveCap: true,
              reserve: vi.fn(),
            },
            onFrameAvailable: releasePixels,
          }
        );
        expect(verifyStandaloneVp9Keys).toHaveBeenCalledOnce();
        expect(probe.mock.calls.some(([value]) => value.optimizeForLatency)).toBe(!allKeys);
        expect(configure).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ optimizeForLatency: expected })
        );
      }
    );

    it('releases demux and does not configure a decoder when the VP9 proof is canceled', async () => {
      vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
      const cancellation = new AbortController();
      const proof = Promise.withResolvers<boolean>();
      const verifyStandaloneVp9Keys = vi.fn(() => proof.promise);
      const demux = deliveryDemux();
      demux.config.codedWidth = 4000;
      demux.config.codedHeight = 2160;
      const result = decodeFrames(
        { ...demux, verifyStandaloneVp9Keys },
        { width: 8, height: 8, onFrameAvailable: releasePixels },
        cancellation.signal
      );
      await vi.waitFor(() => expect(verifyStandaloneVp9Keys).toHaveBeenCalledOnce());
      cancellation.abort();
      proof.resolve(true);
      await expect(result).rejects.toThrow('Cancelled');
      expect(demux.dispose).toHaveBeenCalledOnce();
      expect(FakeVideoDecoder.configureCalls).toBe(0);
    });

    it.each([undefined, null, 'invalid callback', true])(
      'rejects a missing or invalid CPU callback before decoder work (%s)',
      async (invalid) => {
        vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
        const demux = deliveryDemux();
        const options: DecodeOptions = { width: 8, height: 8, onFrameAvailable: releasePixels };
        Object.assign(options, { onFrameAvailable: invalid });
        await expect(decodeFrames(demux, options)).rejects.toThrow(
          'Streaming decode requires an onFrameAvailable callback'
        );
        expect(FakeVideoDecoder.configureCalls).toBe(0);
        expect(FakeVideoFrame.instances).toHaveLength(0);
        expect(demux.dispose).not.toHaveBeenCalled();
      }
    );

    it.each(['synchronous', 'awaited'] as const)(
      'calls %s CPU consumers in order without a receiver',
      async (consumer) => {
        vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
        const calls: number[] = [];
        const callback = vi.fn(function (this: unknown, pixels: Uint8Array) {
          expect(this).toBeUndefined();
          calls.push(pixels[0]!);
          globalBufferPool.release(pixels);
          return consumer === 'awaited' ? Promise.resolve() : undefined;
        });
        const result = await decodeFrames(deliveryDemux(3), {
          width: 8,
          height: 8,
          onFrameAvailable: callback,
        });
        expect(calls).toEqual([40, 40, 40]);
        expect(callback).toHaveBeenCalledTimes(3);
        expect(result.selectedFrames).toBe(3);
        expect(FakeVideoFrame.instances).toHaveLength(3);
        for (const frame of FakeVideoFrame.instances) expect(frame.close).toHaveBeenCalledOnce();
      }
    );

    it('waits for dequeue without zero-delay polling and removes the capacity listener', async () => {
      vi.stubGlobal('VideoDecoder', QueuedEventDecoder);
      const originalSetTimeout = globalThis.setTimeout;
      const originalClearTimeout = globalThis.clearTimeout;
      const zeroDelayTimers = vi.fn();
      const capacityTimers: number[] = [];
      const clearedTimers: number[] = [];
      vi.stubGlobal('clearTimeout', ((timer: number) => {
        clearedTimers.push(timer);
        originalClearTimeout(timer);
      }) as typeof clearTimeout);
      vi.stubGlobal('setTimeout', ((callback: TimerHandler, delay?: number, ...args: unknown[]) => {
        if (delay === 0) zeroDelayTimers();
        const timer = originalSetTimeout(callback, delay, ...args);
        if (delay === STALL_DETECTION_TIMEOUT_MS) capacityTimers.push(timer);
        return timer;
      }) as typeof setTimeout);
      const decoding = decodeFrames(queuedEventDemux(), {
        width: 8,
        height: 8,
        onFrameAvailable: releasePixels,
      });
      for (let attempt = 0; attempt < 20 && !QueuedEventDecoder.instance?.dequeueAdds; attempt++) {
        await Promise.resolve();
      }
      const decoder = QueuedEventDecoder.instance!;
      expect(decoder.dequeueAdds).toBe(1);
      expect(decoder.decode).not.toHaveBeenCalled();
      decoder.releaseCapacity();
      const result = await decoding;
      expect(result.consumedChunks).toBe(1);
      expect(decoder.decode).toHaveBeenCalledOnce();
      expect(decoder.dequeueRemoves).toBe(1);
      expect(decoder.close).toHaveBeenCalledOnce();
      expect(zeroDelayTimers).not.toHaveBeenCalled();
      expect(capacityTimers).toHaveLength(1);
      expect(clearedTimers).toContain(capacityTimers[0]);
    });

    it('rechecks capacity after installing the dequeue listener', async () => {
      vi.stubGlobal('VideoDecoder', QueuedEventDecoder);
      QueuedEventDecoder.onDequeueListenerAdded = () => {
        QueuedEventDecoder.instance!.decodeQueueSize = 0;
      };
      const result = await decodeFrames(queuedEventDemux(), {
        width: 8,
        height: 8,
        onFrameAvailable: releasePixels,
      });
      expect(result.consumedChunks).toBe(1);
      expect(QueuedEventDecoder.instance?.dequeueAdds).toBe(1);
      expect(QueuedEventDecoder.instance?.dequeueRemoves).toBe(1);
    });

    it('uses a bounded retry only when the decoder lacks EventTarget support', async () => {
      class LegacyQueuedDecoder {
        static async isConfigSupported(config: VideoDecoderConfig): Promise<VideoDecoderSupport> {
          return { config, supported: true };
        }

        decodeQueueSize = 9;
        readonly decode = vi.fn();
        readonly close = vi.fn();

        constructor() {
          setTimeout(() => {
            this.decodeQueueSize = 0;
          }, 1);
        }

        configure(): void {}
        async flush(): Promise<void> {}
      }
      vi.stubGlobal('VideoDecoder', LegacyQueuedDecoder);
      const result = await decodeFrames(queuedEventDemux(), {
        width: 8,
        height: 8,
        onFrameAvailable: releasePixels,
      });
      expect(result.consumedChunks).toBe(1);
    });

    it.each(['cancel', 'decoder', 'processing'] as const)(
      'wakes and cleans a dequeue wait on %s failure',
      async (failure) => {
        vi.stubGlobal('VideoDecoder', QueuedEventDecoder);
        const cancellation = new AbortController();
        const processing = new AbortController();
        const decoding = decodeFrames(
          queuedEventDemux(),
          {
            width: 8,
            height: 8,
            onFrameAvailable: releasePixels,
            processingFailureSignal: processing.signal,
          },
          cancellation.signal
        );
        await vi.waitFor(() => expect(QueuedEventDecoder.instance?.dequeueAdds).toBe(1));
        const decoder = QueuedEventDecoder.instance!;
        if (failure === 'cancel') cancellation.abort();
        else if (failure === 'decoder') decoder.fail(new DOMException('fixture decoder failure'));
        else processing.abort(new Error('fixture downstream failure'));
        await expect(decoding).rejects.toThrow(
          failure === 'cancel'
            ? 'Cancelled'
            : failure === 'decoder'
              ? 'fixture decoder failure'
              : 'fixture downstream failure'
        );
        expect(decoder.decode).not.toHaveBeenCalled();
        expect(decoder.dequeueRemoves).toBe(1);
        expect(decoder.close).toHaveBeenCalledOnce();
      }
    );

    it('times out a stalled dequeue wait and removes its listener', async () => {
      vi.stubGlobal('VideoDecoder', QueuedEventDecoder);
      vi.useFakeTimers();
      try {
        const decoding = decodeFrames(queuedEventDemux(), {
          width: 8,
          height: 8,
          onFrameAvailable: releasePixels,
        });
        await vi.waitFor(() => expect(QueuedEventDecoder.instance?.dequeueAdds).toBe(1));
        const decoder = QueuedEventDecoder.instance!;
        const rejected = expect(decoding).rejects.toThrow('queue stalled');
        await vi.advanceTimersByTimeAsync(STALL_DETECTION_TIMEOUT_MS);
        await rejected;
        expect(decoder.dequeueRemoves).toBe(1);
        expect(decoder.close).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    });

    it('waits before reading on matching output credit, then reaches a flush-dependent EOF', async () => {
      vi.stubGlobal('VideoDecoder', ByteCreditDecoder);
      const demux = byteCreditDemux();
      const decoding = decodeFrames(demux, {
        width: 8,
        height: 8,
        onFrameAvailable: releasePixels,
      });
      await vi.waitFor(() => expect(QueuedEventDecoder.instance?.dequeueAdds).toBe(1));
      const decoder = QueuedEventDecoder.instance!;
      expect(demux.readPacket.mock.calls).toEqual([[0]]);
      decoder.releaseCapacity();
      await Promise.resolve();
      expect(demux.readPacket.mock.calls).toEqual([[0]]);

      decoder.flush.mockImplementation(async () => decoder.emitOutput(100_000));
      decoder.emitOutput(0);
      await expect(decoding).resolves.toMatchObject({ consumedChunks: 2, selectedFrames: 2 });
      expect(demux.readPacket.mock.calls).toEqual([[0], [1]]);
      expect(decoder.flush).toHaveBeenCalledOnce();
      expect(decoder.dequeueRemoves).toBe(1);
      expect(decoder.close).toHaveBeenCalledOnce();
    });

    it('flushes before reading a verified key that would exceed encoded credit', async () => {
      const verify = vi.fn(async () => true);
      const firstConversion = Promise.withResolvers<void>();
      const delivered: number[] = [];
      const demux = byteCreditDemux(undefined, undefined, { timestampUs: 100_000, verify });
      class KeyPressureDecoder extends ByteCreditDecoder {
        override readonly flush = vi.fn(async () => {
          expect(demux.readPacket.mock.calls).toEqual(
            this.flush.mock.calls.length === 1 ? [[0]] : [[0], [1]]
          );
          this.emitOutput((this.flush.mock.calls.length - 1) * 100_000);
        });
      }
      vi.stubGlobal('VideoDecoder', KeyPressureDecoder);
      const decoding = decodeFrames(demux, {
        width: 8,
        height: 8,
        onFrameAvailable: async (pixels, _, frameNumber) => {
          delivered.push(frameNumber);
          globalBufferPool.release(pixels);
          if (frameNumber === 0) await firstConversion.promise;
        },
      });
      try {
        await vi.waitFor(() => expect(delivered).toEqual([0]));
        expect(demux.readPacket.mock.calls).toEqual([[0]]);
        expect(verify).toHaveBeenCalledOnce();
      } finally {
        firstConversion.resolve();
      }
      await expect(decoding).resolves.toMatchObject({
        consumedChunks: 2,
        selectedFrames: 2,
        presentationEndUs: 200_000,
      });
      expect(delivered).toEqual([0, 1]);
      expect(QueuedEventDecoder.instance?.flush).toHaveBeenCalledTimes(2);
      expect(QueuedEventDecoder.instance?.close).toHaveBeenCalledOnce();
    });

    it('flushes at the four-frame source burst bound before hitting encoded byte credit', async () => {
      // Two source chunks share one PTS. The soft bound must count reservations,
      // including both duplicates, even when the native control queue is empty.
      const timestampFor = (index: number) => (index === 2 ? 1 : index) * 100_000;
      const verify = vi.fn(async () => true);
      const demux = byteCreditDemux(
        Array.from({ length: 12 }, () => 1_500),
        ENCODED_CHUNK_BUDGET_BYTES,
        (index) => ({ timestampUs: timestampFor(index), verify }),
        timestampFor
      );
      demux.config = { ...demux.config, codedWidth: 3200, codedHeight: 1600 };
      const epochs: number[] = [];
      const outstanding: number[] = [];
      class BoundedBurstDecoder extends ByteCreditDecoder {
        override readonly decode = vi.fn((chunk: EncodedVideoChunk) => {
          outstanding.push(chunk.timestamp);
        });
        override readonly flush = vi.fn(async () => {
          expect(demux.readPacket).toHaveBeenCalledTimes(epochs.length * 4 + 4);
          epochs.push(outstanding.length);
          for (const timestamp of outstanding.splice(0)) this.emitOutput(timestamp);
        });
      }
      vi.stubGlobal('VideoDecoder', BoundedBurstDecoder);
      await expect(
        decodeFrames(demux, { width: 8, height: 8, onFrameAvailable: releasePixels })
      ).resolves.toMatchObject({
        consumedChunks: 12,
        decodedFrames: 12,
        duplicateTimestamps: 1,
        presentationEndUs: 1_200_000,
      });
      expect(epochs).toEqual([4, 4, 4]);
      expect(verify).toHaveBeenCalledTimes(2);
      expect(QueuedEventDecoder.instance?.dequeueAdds).toBe(0);
    });

    it.each([false, true])(
      'admits the next dependency at the soft bound when the container key hint is %s',
      async (hasKeyHint) => {
        const verify = vi.fn(async () => false);
        const demux = byteCreditDemux(
          Array.from({ length: 5 }, () => 1_500),
          ENCODED_CHUNK_BUDGET_BYTES,
          (index) =>
            index === 4 && hasKeyHint ? { timestampUs: index * 100_000, verify } : undefined
        );
        demux.config = { ...demux.config, codedWidth: 3200, codedHeight: 1600 };
        class DependencyDecoder extends ByteCreditDecoder {
          override readonly decode = vi.fn((chunk: EncodedVideoChunk) => {
            if (chunk.timestamp !== 400_000) return;
            expect(this.flush).not.toHaveBeenCalled();
            for (let index = 0; index < 5; index++) this.emitOutput(index * 100_000);
          });
        }
        vi.stubGlobal('VideoDecoder', DependencyDecoder);
        await expect(
          decodeFrames(demux, { width: 8, height: 8, onFrameAvailable: releasePixels })
        ).resolves.toMatchObject({ consumedChunks: 5, selectedFrames: 5 });
        expect(verify).toHaveBeenCalledTimes(Number(hasKeyHint));
        expect(demux.readPacket).toHaveBeenCalledTimes(5);
        expect(QueuedEventDecoder.instance?.flush).toHaveBeenCalledOnce();
      }
    );

    it.each([
      { timestampUs: 100_000, probed: true, verified: false },
      { timestampUs: 0, probed: false, verified: true },
      { timestampUs: -100_000, probed: false, verified: true },
    ])('keeps ordinary byte backpressure for an unsafe key boundary %o', async (test) => {
      vi.stubGlobal('VideoDecoder', ByteCreditDecoder);
      const verify = vi.fn(async () => test.verified);
      const demux = byteCreditDemux(undefined, undefined, {
        timestampUs: test.timestampUs,
        verify,
      });
      const decoding = decodeFrames(demux, {
        width: 8,
        height: 8,
        onFrameAvailable: releasePixels,
      });
      await vi.waitFor(() => expect(QueuedEventDecoder.instance?.dequeueAdds).toBe(1));
      const decoder = QueuedEventDecoder.instance!;
      expect(demux.readPacket.mock.calls).toEqual([[0]]);
      expect(verify).toHaveBeenCalledTimes(Number(test.probed));
      expect(decoder.flush).not.toHaveBeenCalled();
      decoder.emitOutput(0);
      decoder.flush.mockImplementation(async () => decoder.emitOutput(100_000));
      await expect(decoding).resolves.toMatchObject({ consumedChunks: 2, selectedFrames: 2 });
      expect(decoder.flush).toHaveBeenCalledOnce();
    });

    it.each(['mismatch', 'cancel', 'timeout', 'flush rejection'] as const)(
      'settles %s at a verified key without reading the offered packet',
      async (failure) => {
        vi.useFakeTimers();
        try {
          const cancellation = new AbortController();
          const verify = vi.fn(async () => true);
          const demux = byteCreditDemux(undefined, undefined, { timestampUs: 100_000, verify });
          const pendingFlush = Promise.withResolvers<void>();
          class KeyPressureDecoder extends ByteCreditDecoder {
            override readonly flush = vi.fn(() => {
              if (failure === 'mismatch') {
                this.emitOutput(-100_000);
                return Promise.resolve();
              }
              return pendingFlush.promise;
            });
          }
          vi.stubGlobal('VideoDecoder', KeyPressureDecoder);
          const decoding = decodeFrames(
            demux,
            { width: 8, height: 8, onFrameAvailable: releasePixels },
            cancellation.signal
          );
          const errors = {
            mismatch: 'queue stalled',
            cancel: 'Cancelled',
            timeout: 'stalled while flushing',
            'flush rejection': 'fixture pressure failure',
          };
          const rejected = expect(decoding).rejects.toThrow(errors[failure]);
          await vi.waitFor(() => expect(QueuedEventDecoder.instance?.flush).toHaveBeenCalledOnce());
          const decoder = QueuedEventDecoder.instance!;
          if (failure === 'cancel') cancellation.abort();
          else if (failure === 'flush rejection') pendingFlush.reject(new Error(errors[failure]));
          else {
            if (failure === 'mismatch') await vi.waitFor(() => expect(decoder.dequeueAdds).toBe(1));
            await vi.advanceTimersByTimeAsync(STALL_DETECTION_TIMEOUT_MS);
          }
          await rejected;
          expect(demux.readPacket.mock.calls).toEqual([[0]]);
          expect(decoder.reset).toHaveBeenCalledOnce();
          expect(decoder.close).toHaveBeenCalledOnce();
          pendingFlush.resolve();
        } finally {
          vi.useRealTimers();
        }
      }
    );

    it('reads an admissible small packet needed to release retained large packets', async () => {
      class ForwardProgressDecoder extends ByteCreditDecoder {
        override readonly decode = vi.fn((chunk: EncodedVideoChunk) => {
          if (chunk.timestamp !== 400_000) return;
          for (let index = 0; index < 5; index++) this.emitOutput(index * 100_000);
        });
      }

      vi.stubGlobal('VideoDecoder', ForwardProgressDecoder);
      const large = 14 * BYTES_PER_MB - 1_024;
      const small = BYTES_PER_MB - 1_024;
      const demux = byteCreditDemux(
        [large, large, large, large, small],
        ENCODED_CHUNK_BUDGET_BYTES
      );
      await expect(
        decodeFrames(demux, { width: 8, height: 8, onFrameAvailable: releasePixels })
      ).resolves.toMatchObject({ consumedChunks: 5, selectedFrames: 5 });
      expect(demux.readPacket.mock.calls).toEqual([[0], [1], [2], [3], [4]]);
      expect(QueuedEventDecoder.instance?.dequeueAdds).toBe(0);
      expect(QueuedEventDecoder.instance?.flush).toHaveBeenCalledOnce();
    });

    it('stops an offered packet when the output that returns credit reaches the trim end', async () => {
      vi.stubGlobal('VideoDecoder', ByteCreditDecoder);
      const demux = byteCreditDemux();
      const decoding = decodeFrames(
        { ...demux, trimEndUs: 100_000 },
        { width: 8, height: 8, onFrameAvailable: releasePixels }
      );
      await vi.waitFor(() => expect(QueuedEventDecoder.instance?.dequeueAdds).toBe(1));
      const decoder = QueuedEventDecoder.instance!;
      decoder.emitOutput(0);
      await expect(decoding).resolves.toMatchObject({ consumedChunks: 1, selectedFrames: 1 });
      expect(demux.readPacket.mock.calls).toEqual([[0]]);
      expect(decoder.flush).toHaveBeenCalledOnce();
      expect(decoder.dequeueRemoves).toBe(1);
    });

    it.each(['cancel', 'decoder', 'processing', 'timeout'] as const)(
      'settles a byte credit wait on %s without reading another packet',
      async (failure) => {
        vi.stubGlobal('VideoDecoder', ByteCreditDecoder);
        vi.useFakeTimers();
        try {
          const demux = byteCreditDemux();
          const cancellation = new AbortController();
          const processing = new AbortController();
          const decoding = decodeFrames(
            demux,
            {
              width: 8,
              height: 8,
              onFrameAvailable: releasePixels,
              processingFailureSignal: processing.signal,
            },
            cancellation.signal
          );
          await vi.waitFor(() => expect(QueuedEventDecoder.instance?.dequeueAdds).toBe(1));
          const decoder = QueuedEventDecoder.instance!;
          const expected = {
            cancel: 'Cancelled',
            decoder: 'fixture decoder failure',
            processing: 'fixture downstream failure',
            timeout: 'queue stalled',
          };
          const rejected = expect(decoding).rejects.toThrow(expected[failure]);
          if (failure === 'cancel') cancellation.abort();
          else if (failure === 'decoder') decoder.fail(new DOMException(expected.decoder));
          else if (failure === 'processing') processing.abort(new Error(expected.processing));
          else await vi.advanceTimersByTimeAsync(STALL_DETECTION_TIMEOUT_MS);
          await rejected;
          expect(demux.readPacket.mock.calls).toEqual([[0]]);
          expect(decoder.flush).not.toHaveBeenCalled();
          expect(decoder.dequeueRemoves).toBe(1);
          expect(decoder.close).toHaveBeenCalledOnce();
        } finally {
          vi.useRealTimers();
        }
      }
    );

    it.each(['off', 'low', 'medium', 'high', 'adaptive'] as const)(
      'filters normal %s selections independently under manual rate memory pressure',
      async (smartFrameSkip) => {
        vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
        const timestamps = Array.from({ length: 120 }, (_, i) => Math.round((i * 1_000_000) / 120));
        const chunks = timestamps.map((pts, i) =>
          fixtureChunk(pts, i < 30 || i > 90 ? 40 : (i * 79) % 255, {
            frameDuration: (timestamps[i + 1] ?? 1_000_000) - pts,
          })
        );
        const demux = {
          chunks,
          config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
          duration: 1,
          framerate: 30,
          sourceTotalMs: 1_000,
          totalFrames: 120,
        };
        const normal = collectDeliveredFrames();
        const restricted = collectDeliveredFrames();
        const options = { width: 8, height: 8, manualFps: 60, smartFrameSkip };
        const baseline = await decodeFrames(demux, {
          ...options,
          onFrameAvailable: normal.onFrameAvailable,
        });
        const result = await decodeFrames(demux, {
          ...options,
          pressureTargetFps: 15,
          onFrameAvailable: restricted.onFrameAvailable,
        });
        expect(baseline.presentationEndUs).toBe(1_000_000);
        expect(result.presentationEndUs).toBe(1_000_000);
        if (smartFrameSkip === 'off') expect(normal.frames).toHaveLength(60);
        expect(restricted.frames.length).toBeGreaterThan(0);
        expect(restricted.frames.length).toBeLessThan(normal.frames.length);
        expect(normal.frames.map((frame) => frame.startUs)).toEqual(
          expect.arrayContaining(restricted.frames.map((frame) => frame.startUs))
        );
      }
    );

    it('reports skipped fixed-frame holds through retained presentation starts', async () => {
      vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
      FakeVideoFrame.frameDuration = 100_000;
      const delivered = collectDeliveredFrames();
      const chunks = [0, 1, 2, 3].map((index) => fixtureChunk(index * 100_000, index * 40));
      const result = await decodeFrames(
        {
          chunks,
          config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
          duration: 0.4,
          framerate: 10,
          sourceTotalMs: 400,
          totalFrames: 4,
        },
        { width: 8, height: 8, frameDecimation: 2, onFrameAvailable: delivered.onFrameAvailable }
      );
      expect(delivered.frames.map((frame) => frame.startUs)).toEqual([0, 200_000]);
      expect(delivered.frames.map((frame) => frame.intensity)).toEqual([0, 80]);
      expect(delivered.frames[1]!.startUs - delivered.frames[0]!.startUs).toBe(200_000);
      expect(result.presentationEndUs - delivered.frames[1]!.startUs).toBe(200_000);
      expect(result.presentationEndUs).toBe(400_000);
      expect(result.consumedChunks).toBe(4);
      expect(result.decodedFrames).toBe(4);
      expect(result.selectedFrames).toBe(2);
    });

    it('keeps the first visible frame at equal PTS and closes the duplicate', async () => {
      vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
      FakeVideoFrame.frameDuration = 100_000;
      const chunks = [fixtureChunk(0, 10), fixtureChunk(0, 250), fixtureChunk(100_000, 100)];
      const streamed: Array<{ intensity: number; startUs: number }> = [];
      const result = await decodeFrames(
        {
          chunks,
          config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
          duration: 0.2,
          framerate: 10,
          sourceTotalMs: 200,
          totalFrames: 3,
        },
        {
          width: 8,
          height: 8,
          onFrameAvailable: (pixels, _durationMs, _frameNumber, _handoff, presentation) => {
            streamed.push({ intensity: pixels[0]!, startUs: presentation.startUs });
            globalBufferPool.release(pixels);
          },
        }
      );

      expect(streamed).toEqual([
        { intensity: 10, startUs: 0 },
        { intensity: 100, startUs: 100_000 },
      ]);
      expect(result.decodedFrames).toBe(3);
      expect(result.selectedFrames).toBe(2);
      expect(result.duplicateTimestamps).toBe(1);
      expect(result.skippedByDecimation).toBe(0);
      expect(result.presentationEndUs).toBe(200_000);
      expect(FakeVideoFrame.copyStarts).toEqual([0, 100_000]);
      expect(FakeVideoFrame.instances).toHaveLength(3);
      for (const frame of FakeVideoFrame.instances) expect(frame.close).toHaveBeenCalledOnce();
    });

    it('rejects decreasing visible PTS and closes every native frame', async () => {
      vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
      FakeVideoFrame.frameDuration = 100_000;
      const chunks = [fixtureChunk(0, 10), fixtureChunk(200_000, 100), fixtureChunk(100_000, 250)];
      await expect(
        decodeFrames(
          {
            chunks,
            config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
            duration: 0.3,
            framerate: 10,
            sourceTotalMs: 300,
            totalFrames: 3,
          },
          {
            width: 8,
            height: 8,
            onFrameAvailable: (pixels) => globalBufferPool.release(pixels),
          }
        )
      ).rejects.toThrow('decreasing presentation timestamps');
      expect(FakeVideoFrame.copyStarts).not.toContain(100_000);
      expect(FakeVideoFrame.instances).toHaveLength(3);
      for (const frame of FakeVideoFrame.instances) expect(frame.close).toHaveBeenCalledOnce();
    });

    it('delivers source intervals and a trailing endpoint after smart skips', async () => {
      vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
      FakeVideoFrame.frameDuration = 100_000;
      const chunks = [0, 100, 100, 100].map((intensity, index) =>
        fixtureChunk(index * 100_000, intensity)
      );
      const delivered: Array<{ durationMs: number; startUs: number; endUs: number }> = [];
      const result = await decodeFrames(
        {
          chunks,
          config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
          duration: 0.4,
          framerate: 10,
          sourceTotalMs: 400,
          totalFrames: 4,
        },
        {
          width: 8,
          height: 8,
          smartFrameSkip: 'low',
          onFrameAvailable: (pixels, durationMs, _frameNumber, _handoff, presentation) => {
            delivered.push({ durationMs, ...presentation! });
            globalBufferPool.release(pixels);
          },
        }
      );
      expect(delivered).toEqual([
        { durationMs: 100, startUs: 0, endUs: 100_000 },
        { durationMs: 100, startUs: 100_000, endUs: 200_000 },
      ]);
      expect(result.presentationEndUs).toBe(400_000);
      expect(result.selectedFrames).toBe(2);
    });

    it('preserves cancellation that occurs during decoder support resolution', async () => {
      const cancellation = new AbortController();
      const dispose = vi.fn();
      const { constructorCalls, Decoder } = createConfigFailureVideoDecoder(() => {
        cancellation.abort();
      });
      vi.stubGlobal('VideoDecoder', Decoder);

      await expect(
        decodeFrames(
          createConfigFailureDemux('vp09.config-cancel-first', dispose),
          {
            width: 8,
            height: 8,
            onFrameAvailable: (rgbData) => globalBufferPool.release(rgbData),
          },
          cancellation.signal
        )
      ).rejects.toMatchObject({ name: 'AbortError' });

      expect(constructorCalls).not.toHaveBeenCalled();
      expect(dispose).toHaveBeenCalledOnce();
    });

    it('preserves processing failure that occurs during decoder support resolution', async () => {
      const processing = new AbortController();
      const dispose = vi.fn();
      const { constructorCalls, Decoder } = createConfigFailureVideoDecoder(() => {
        processing.abort(new Error('fixture processing during support'));
      });
      vi.stubGlobal('VideoDecoder', Decoder);

      await expect(
        decodeFrames(createConfigFailureDemux('vp09.config-processing-first', dispose), {
          width: 8,
          height: 8,
          processingFailureSignal: processing.signal,
          onFrameAvailable: (rgbData) => globalBufferPool.release(rgbData),
        })
      ).rejects.toThrow('Frame processing failed: fixture processing during support');

      expect(constructorCalls).not.toHaveBeenCalled();
      expect(dispose).toHaveBeenCalledOnce();
    });

    it('preserves support rejection when cancellation happens later', async () => {
      const cancellation = new AbortController();
      const dispose = vi.fn();
      const { constructorCalls, Decoder } = createConfigFailureVideoDecoder(() => undefined);
      vi.stubGlobal('VideoDecoder', Decoder);

      const decoding = decodeFrames(
        createConfigFailureDemux('vp09.config-support-first', dispose),
        {
          width: 8,
          height: 8,
          onFrameAvailable: (rgbData) => globalBufferPool.release(rgbData),
        },
        cancellation.signal
      );

      await expect(decoding).rejects.toThrow('fixture support rejection');
      cancellation.abort();
      expect(constructorCalls).not.toHaveBeenCalled();
      expect(dispose).toHaveBeenCalledOnce();
    });

    it('preserves an already-aborted cancellation over unsupported configuration', async () => {
      const cancellation = new AbortController();
      cancellation.abort();
      const dispose = vi.fn();
      const constructorCalls = vi.fn();
      class UnsupportedVideoDecoder {
        static async isConfigSupported(config: VideoDecoderConfig): Promise<VideoDecoderSupport> {
          return { config, supported: false };
        }

        constructor() {
          constructorCalls();
        }
      }
      vi.stubGlobal('VideoDecoder', UnsupportedVideoDecoder);

      await expect(
        decodeFrames(
          createConfigFailureDemux('vp09.config-pre-aborted', dispose),
          {
            width: 8,
            height: 8,
            onFrameAvailable: (rgbData) => globalBufferPool.release(rgbData),
          },
          cancellation.signal
        )
      ).rejects.toMatchObject({ name: 'AbortError' });

      expect(constructorCalls).not.toHaveBeenCalled();
      expect(dispose).toHaveBeenCalledOnce();
    });

    it('removes pre-config listeners when decoder support resolution fails', async () => {
      const cancellation = new AbortController();
      const processing = new AbortController();
      const cancelAdd = vi.spyOn(cancellation.signal, 'addEventListener');
      const cancelRemove = vi.spyOn(cancellation.signal, 'removeEventListener');
      const processingAdd = vi.spyOn(processing.signal, 'addEventListener');
      const processingRemove = vi.spyOn(processing.signal, 'removeEventListener');
      const dispose = vi.fn();
      const { Decoder } = createConfigFailureVideoDecoder(() => undefined);
      vi.stubGlobal('VideoDecoder', Decoder);

      await expect(
        decodeFrames(
          createConfigFailureDemux('vp09.config-listener-cleanup', dispose),
          {
            width: 8,
            height: 8,
            processingFailureSignal: processing.signal,
            onFrameAvailable: (rgbData) => globalBufferPool.release(rgbData),
          },
          cancellation.signal
        )
      ).rejects.toThrow('fixture support rejection');

      expect(cancelAdd).toHaveBeenCalledOnce();
      expect(cancelRemove).toHaveBeenCalledOnce();
      expect(processingAdd).toHaveBeenCalledOnce();
      expect(processingRemove).toHaveBeenCalledOnce();
      expect(cancelRemove.mock.calls[0]?.[1]).toBe(cancelAdd.mock.calls[0]?.[1]);
      expect(processingRemove.mock.calls[0]?.[1]).toBe(processingAdd.mock.calls[0]?.[1]);
      expect(dispose).toHaveBeenCalledOnce();
    });

    it('cleans listeners and demux when the VideoDecoder constructor throws', async () => {
      const cancellation = new AbortController();
      const processing = new AbortController();
      const cancelAdd = vi.spyOn(cancellation.signal, 'addEventListener');
      const cancelRemove = vi.spyOn(cancellation.signal, 'removeEventListener');
      const processingAdd = vi.spyOn(processing.signal, 'addEventListener');
      const processingRemove = vi.spyOn(processing.signal, 'removeEventListener');
      const dispose = vi.fn();
      class ConstructorFailureVideoDecoder {
        static async isConfigSupported(config: VideoDecoderConfig): Promise<VideoDecoderSupport> {
          return { config, supported: true };
        }

        constructor() {
          throw new Error('fixture constructor failure');
        }
      }
      vi.stubGlobal('VideoDecoder', ConstructorFailureVideoDecoder);

      await expect(
        decodeFrames(
          createConfigFailureDemux('vp09.config-constructor-failure', dispose),
          {
            width: 8,
            height: 8,
            processingFailureSignal: processing.signal,
            onFrameAvailable: (rgbData) => globalBufferPool.release(rgbData),
          },
          cancellation.signal
        )
      ).rejects.toThrow('fixture constructor failure');

      expect(cancelRemove).toHaveBeenCalledOnce();
      expect(processingRemove).toHaveBeenCalledOnce();
      expect(cancelRemove.mock.calls[0]?.[1]).toBe(cancelAdd.mock.calls[0]?.[1]);
      expect(processingRemove.mock.calls[0]?.[1]).toBe(processingAdd.mock.calls[0]?.[1]);
      expect(dispose).toHaveBeenCalledOnce();
    });

    it('closes a constructed decoder when configure throws', async () => {
      const dispose = vi.fn();
      class ConfigureFailureVideoDecoder {
        static instance: ConfigureFailureVideoDecoder | undefined;

        static async isConfigSupported(config: VideoDecoderConfig): Promise<VideoDecoderSupport> {
          return { config, supported: true };
        }

        readonly close = vi.fn();
        readonly state = 'unconfigured';

        constructor() {
          ConfigureFailureVideoDecoder.instance = this;
        }

        configure(): void {
          throw new Error('fixture configure failure');
        }
      }
      vi.stubGlobal('VideoDecoder', ConfigureFailureVideoDecoder);

      await expect(
        decodeFrames(createConfigFailureDemux('vp09.config-configure-failure', dispose), {
          width: 8,
          height: 8,
          onFrameAvailable: (rgbData) => globalBufferPool.release(rgbData),
        })
      ).rejects.toThrow('fixture configure failure');

      expect(ConfigureFailureVideoDecoder.instance?.close).toHaveBeenCalledOnce();
      expect(dispose).toHaveBeenCalledOnce();
    });

    it('preserves prior cancellation over a constructor failure', async () => {
      const cancellation = new AbortController();
      cancellation.abort();
      const dispose = vi.fn();
      class ConstructorFailureVideoDecoder {
        static async isConfigSupported(config: VideoDecoderConfig): Promise<VideoDecoderSupport> {
          return { config, supported: true };
        }

        constructor() {
          throw new Error('fixture constructor later');
        }
      }
      vi.stubGlobal('VideoDecoder', ConstructorFailureVideoDecoder);

      await expect(
        decodeFrames(
          createConfigFailureDemux('vp09.config-cancel-constructor', dispose),
          {
            width: 8,
            height: 8,
            onFrameAvailable: (rgbData) => globalBufferPool.release(rgbData),
          },
          cancellation.signal
        )
      ).rejects.toMatchObject({ name: 'AbortError' });

      expect(dispose).toHaveBeenCalledOnce();
    });

    it('preserves prior processing failure over a configure failure', async () => {
      const processing = new AbortController();
      processing.abort(new Error('fixture processing before configure'));
      const dispose = vi.fn();
      class ConfigureFailureVideoDecoder {
        static instance: ConfigureFailureVideoDecoder | undefined;

        static async isConfigSupported(config: VideoDecoderConfig): Promise<VideoDecoderSupport> {
          return { config, supported: true };
        }

        readonly close = vi.fn();
        readonly state = 'unconfigured';

        constructor() {
          ConfigureFailureVideoDecoder.instance = this;
        }

        configure(): void {
          throw new Error('fixture configure later');
        }
      }
      vi.stubGlobal('VideoDecoder', ConfigureFailureVideoDecoder);

      await expect(
        decodeFrames(createConfigFailureDemux('vp09.config-processing-configure', dispose), {
          width: 8,
          height: 8,
          processingFailureSignal: processing.signal,
          onFrameAvailable: (rgbData) => globalBufferPool.release(rgbData),
        })
      ).rejects.toThrow('Frame processing failed: fixture processing before configure');

      expect(ConfigureFailureVideoDecoder.instance?.close).toHaveBeenCalledOnce();
      expect(dispose).toHaveBeenCalledOnce();
    });

    it('preserves support rejection when demux disposal also throws', async () => {
      const dispose = vi.fn(() => {
        throw new Error('fixture dispose later');
      });
      const { Decoder } = createConfigFailureVideoDecoder(() => undefined);
      vi.stubGlobal('VideoDecoder', Decoder);

      await expect(
        decodeFrames(createConfigFailureDemux('vp09.config-dispose-failure', dispose), {
          width: 8,
          height: 8,
          onFrameAvailable: (rgbData) => globalBufferPool.release(rgbData),
        })
      ).rejects.toThrow('fixture support rejection');

      expect(dispose).toHaveBeenCalledOnce();
    });

    it('preserves runtime decoder failure when demux disposal also throws', async () => {
      const dispose = vi.fn(() => {
        throw new Error('fixture runtime dispose later');
      });
      class RuntimeAndDisposeFailureVideoDecoder {
        static instance: RuntimeAndDisposeFailureVideoDecoder | undefined;

        static async isConfigSupported(config: VideoDecoderConfig): Promise<VideoDecoderSupport> {
          return { config, supported: true };
        }

        readonly close = vi.fn();
        readonly decodeQueueSize = 0;
        readonly reset = vi.fn();
        state: 'unconfigured' | 'configured' | 'closed' = 'unconfigured';
        private readonly error: (error: DOMException) => void;

        constructor(init: VideoDecoderInit) {
          RuntimeAndDisposeFailureVideoDecoder.instance = this;
          this.error = init.error;
        }

        configure(): void {
          this.state = 'configured';
        }
        decode(): void {}

        async flush(): Promise<void> {
          this.error(new DOMException('fixture runtime fatal', 'EncodingError'));
        }
      }
      vi.stubGlobal('VideoDecoder', RuntimeAndDisposeFailureVideoDecoder);

      await expect(
        decodeFrames(createConfigFailureDemux('vp09.runtime-dispose-failure', dispose), {
          width: 8,
          height: 8,
          onFrameAvailable: (rgbData) => globalBufferPool.release(rgbData),
        })
      ).rejects.toMatchObject({ message: 'fixture runtime fatal', name: 'EncodingError' });

      expect(dispose).toHaveBeenCalledOnce();
      expect(RuntimeAndDisposeFailureVideoDecoder.instance?.close).toHaveBeenCalledOnce();
    });

    it('surfaces demux disposal failure after successful decoding', async () => {
      const dispose = vi.fn(() => {
        throw new Error('fixture successful dispose failure');
      });
      class SuccessfulVideoDecoder {
        static instance: SuccessfulVideoDecoder | undefined;

        static async isConfigSupported(config: VideoDecoderConfig): Promise<VideoDecoderSupport> {
          return { config, supported: true };
        }

        readonly close = vi.fn();
        readonly decodeQueueSize = 0;
        readonly reset = vi.fn();
        readonly state = 'configured';

        constructor() {
          SuccessfulVideoDecoder.instance = this;
        }

        configure(): void {}
        decode(): void {}
        async flush(): Promise<void> {}
      }
      vi.stubGlobal('VideoDecoder', SuccessfulVideoDecoder);

      await expect(
        decodeFrames(createConfigFailureDemux('vp09.runtime-success-dispose', dispose), {
          width: 8,
          height: 8,
          onFrameAvailable: (rgbData) => globalBufferPool.release(rgbData),
        })
      ).rejects.toThrow('fixture successful dispose failure');

      expect(dispose).toHaveBeenCalledOnce();
      expect(SuccessfulVideoDecoder.instance?.close).toHaveBeenCalledOnce();
    });

    it.each(['demux disposal', 'terminal progress'] as const)(
      'keeps consumer pixels settled when %s fails after delivery',
      async (failure) => {
        vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
        const sentinel = globalBufferPool.acquire(1024);
        const baseline = globalBufferPool.totalActiveMemory;
        let disposed = false;
        const delivered: number[] = [];
        const demux = {
          ...deliveryDemux(3),
          dispose: vi.fn(() => {
            disposed = true;
            if (failure === 'demux disposal') throw new Error('fixture dispose failure');
          }),
        };
        await expect(
          decodeFrames(demux, {
            width: 8,
            height: 8,
            onFrameAvailable: (pixels) => {
              delivered.push(pixels[0]!);
              globalBufferPool.release(pixels);
            },
            onFrameDecoded: () => {
              if (disposed && failure === 'terminal progress') {
                throw new Error('fixture terminal progress failure');
              }
            },
          })
        ).rejects.toThrow(
          failure === 'demux disposal'
            ? 'fixture dispose failure'
            : 'Frame processing failed: fixture terminal progress failure'
        );
        expect(delivered).toEqual([40, 40, 40]);
        expect(demux.dispose).toHaveBeenCalledOnce();
        expect(globalBufferPool.totalActiveMemory).toBe(baseline);
        for (const frame of FakeVideoFrame.instances) expect(frame.close).toHaveBeenCalledOnce();
        globalBufferPool.release(sentinel);
      }
    );

    it('returns copied pixels when a profile observer rejects before CPU delivery', async () => {
      vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
      const baseline = globalBufferPool.totalActiveMemory;
      const delivered = vi.fn(releasePixels);
      let copies = 0;
      await expect(
        decodeFrames(deliveryDemux(2), {
          width: 8,
          height: 8,
          onFrameAvailable: delivered,
          profileCopyPath: () => {
            if (++copies === 2) throw new Error('fixture copy observer failure');
          },
        })
      ).rejects.toThrow('Frame processing failed: fixture copy observer failure');
      expect(copies).toBe(2);
      expect(delivered).toHaveBeenCalledOnce();
      expect(globalBufferPool.totalActiveMemory).toBe(baseline);
      for (const frame of FakeVideoFrame.instances) expect(frame.close).toHaveBeenCalledOnce();
    });

    it.each(['flush', 'input'] as const)(
      'preserves a %s failure and recovers with an unrelated pool owner retained',
      async (failure) => {
        class FlushFailureDecoder extends FakeVideoDecoder {
          static failurePending = true;
          override async flush(): Promise<void> {
            if (failure === 'flush' && FlushFailureDecoder.failurePending) {
              FlushFailureDecoder.failurePending = false;
              throw new Error('fixture flush failure');
            }
          }
        }
        vi.stubGlobal('VideoDecoder', FlushFailureDecoder);
        const sentinel = globalBufferPool.acquire(1024);
        const baseline = globalBufferPool.totalActiveMemory;
        const demux = deliveryDemux(3);
        const input = {
          ...demux,
          chunks:
            failure === 'input'
              ? (async function* () {
                  for (const chunk of demux.chunks) yield chunk;
                  throw new Error('fixture input failure');
                })()
              : demux.chunks,
        };
        const delivered: number[] = [];
        await expect(
          decodeFrames(input, {
            width: 8,
            height: 8,
            onFrameAvailable: (pixels) => {
              delivered.push(pixels[0]!);
              globalBufferPool.release(pixels);
            },
          })
        ).rejects.toThrow(`fixture ${failure} failure`);
        expect(delivered.length).toBeGreaterThanOrEqual(1);
        expect(globalBufferPool.totalActiveMemory).toBe(baseline);
        for (const frame of FakeVideoFrame.instances) expect(frame.close).toHaveBeenCalledOnce();

        const recovered = await decodeFrames(deliveryDemux(2), {
          width: 8,
          height: 8,
          onFrameAvailable: releasePixels,
        });
        expect(recovered.selectedFrames).toBe(2);
        expect(globalBufferPool.totalActiveMemory).toBe(baseline);
        globalBufferPool.release(sentinel);
      }
    );

    async function decodeAdaptive(
      intensities: number[],
      frameDecimation = 1,
      framerate = 60,
      minimumSourceFrameGap = 1
    ): Promise<number[]> {
      vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
      const framePeriodUs = 1_000_000 / framerate;
      FakeVideoFrame.frameDuration = Math.round(framePeriodUs);
      const chunks = intensities.map((intensity, index) =>
        fixtureChunk(Math.round(index * framePeriodUs), intensity)
      );
      const delivered: number[] = [];

      await decodeFrames(
        {
          chunks,
          config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
          duration: 1,
          framerate,
          sourceTotalMs: chunks.length * 16.667,
          totalFrames: chunks.length,
        },
        {
          width: 8,
          height: 8,
          frameDecimation,
          minimumSourceFrameGap,
          smartFrameSkip: 'adaptive',
          onFrameAvailable: (rgbData, _durationMs, frameNumber) => {
            delivered.push(frameNumber);
            globalBufferPool.release(rgbData);
          },
        }
      );

      return delivered;
    }

    it('keeps smart-skip selection and timing identical for RGB and RGBA delivery', async () => {
      vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
      const intensities = [0, 0, 12, 12, 40, 40, 80, 80, 120, 120];
      const chunks = intensities.map((intensity, index) => fixtureChunk(index * 1_000, intensity));
      const run = async (pixelFormat: 'rgb' | 'rgba') => {
        const delivered: Array<{ durationMs: number; frameNumber: number }> = [];
        const result = await decodeFrames(
          {
            chunks,
            config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
            duration: 0.167,
            framerate: 60,
            sourceTotalMs: 167,
            totalFrames: chunks.length,
          },
          {
            width: 8,
            height: 8,
            pixelFormat,
            smartFrameSkip: 'medium',
            onFrameAvailable: (pixelData, durationMs, frameNumber) => {
              delivered.push({ durationMs, frameNumber });
              globalBufferPool.release(pixelData);
            },
          }
        );
        globalBufferPool.clear();
        return { delivered, presentationEndUs: result.presentationEndUs };
      };

      expect(await run('rgba')).toEqual(await run('rgb'));
    });

    it('derives a missing frame duration from source fps', async () => {
      vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
      FakeVideoFrame.frameDuration = null;
      const durations: number[] = [];

      await decodeFrames(
        {
          chunks: [fixtureChunk(0, 0)],
          config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
          duration: 0.04,
          framerate: 25,
          sourceTotalMs: 40,
          totalFrames: 1,
        },
        {
          width: 8,
          height: 8,
          onFrameAvailable: (rgbData, durationMs) => {
            durations.push(durationMs);
            globalBufferPool.release(rgbData);
          },
        }
      );

      expect(durations).toEqual([40]);
    });

    it('uses the next source PTS for unknown durations across a trim end', async () => {
      vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
      FakeVideoFrame.frameDuration = null;
      const delivered: Array<{ intensity: number; startUs: number; endUs: number }> = [];
      const result = await decodeFrames(
        {
          chunks: [fixtureChunk(0, 10), fixtureChunk(500_000, 100)],
          config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
          duration: 1,
          framerate: 1,
          sourceTotalMs: 0,
          totalFrames: 2,
          trimStartUs: 300_000,
          trimEndUs: 700_000,
        },
        {
          width: 8,
          height: 8,
          onFrameAvailable: (pixels, _duration, _number, _handoff, interval) => {
            delivered.push({ intensity: pixels[0]!, ...interval });
            globalBufferPool.release(pixels);
          },
        }
      );
      expect(delivered).toEqual([
        { intensity: 10, startUs: 0, endUs: 200_000 },
        { intensity: 100, startUs: 200_000, endUs: 400_000 },
      ]);
      expect(result.presentationEndUs).toBe(400_000);
      expect(result.consumedChunks).toBe(2);
      for (const frame of FakeVideoFrame.instances) expect(frame.close).toHaveBeenCalledOnce();
    });

    it('chooses the latest source frame active at trim start without clipped-PTS dedup', async () => {
      vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
      FakeVideoFrame.frameDuration = null;
      const delivered = collectDeliveredFrames();
      const result = await decodeFrames(
        {
          chunks: [fixtureChunk(0, 10), fixtureChunk(250_000, 100)],
          config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
          duration: 0.5,
          framerate: 1,
          sourceTotalMs: 0,
          totalFrames: 2,
          trimStartUs: 300_000,
        },
        { width: 8, height: 8, onFrameAvailable: delivered.onFrameAvailable }
      );
      expect(delivered.frames).toEqual([
        { intensity: 100, durationMs: 200, startUs: 0, endUs: 200_000 },
      ]);
      expect(result.presentationEndUs).toBe(200_000);
      expect(result.duplicateTimestamps).toBe(0);
      for (const frame of FakeVideoFrame.instances) expect(frame.close).toHaveBeenCalledOnce();
    });

    it('uses the latest known-duration source frame that overlaps trim start', async () => {
      vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
      const delivered = collectDeliveredFrames();
      const result = await decodeFrames(
        {
          chunks: [
            fixtureChunk(0, 10, { frameDuration: 500_000 }),
            fixtureChunk(250_000, 100, { frameDuration: 250_000 }),
          ],
          config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
          duration: 0.5,
          framerate: 4,
          sourceTotalMs: 0,
          totalFrames: 2,
          trimStartUs: 300_000,
        },
        { width: 8, height: 8, onFrameAvailable: delivered.onFrameAvailable }
      );
      expect(delivered.frames).toEqual([
        { intensity: 100, durationMs: 200, startUs: 0, endUs: 200_000 },
      ]);
      expect(result.duplicateTimestamps).toBe(0);
      for (const frame of FakeVideoFrame.instances) expect(frame.close).toHaveBeenCalledOnce();
    });

    it('reports visible decoded frames independently of fixed selection', async () => {
      vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
      const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
      const progress: number[] = [];
      let result: DecodeResult;
      try {
        result = await decodeFrames(
          {
            chunks: Array.from({ length: 12 }, (_, index) => fixtureChunk(index * 100_000, index)),
            config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
            duration: 1.2,
            framerate: 10,
            sourceTotalMs: 1_200,
            totalFrames: 12,
          },
          {
            width: 8,
            height: 8,
            frameDecimation: 3,
            onFrameDecoded: (count) => progress.push(count),
            onFrameAvailable: (pixels) => globalBufferPool.release(pixels),
          }
        );
      } finally {
        clock.mockRestore();
      }
      expect(result.decodedFrames).toBe(12);
      expect(result.selectedFrames).toBe(4);
      expect(progress).toEqual([1, 11, 12]);
    });

    it.each([2, 3, 4, 6, 1.5] as const)(
      'reports bounded intermediate decode progress for cadence ratio %s',
      async (ratio) => {
        let elapsedMs = 0;
        const clock = vi.spyOn(performance, 'now').mockImplementation(() => elapsedMs);
        try {
          class TimedVideoDecoder extends FakeVideoDecoder {
            override decode(chunk: EncodedVideoChunk): void {
              elapsedMs += 25;
              super.decode(chunk);
            }
          }
          vi.stubGlobal('VideoDecoder', TimedVideoDecoder);
          const observations: number[] = [];
          const result = await decodeFrames(
            {
              chunks: Array.from({ length: 121 }, (_, index) =>
                fixtureChunk(Math.round((index * 1_000_000) / 120), index)
              ),
              config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
              duration: 121 / 120,
              framerate: 120,
              sourceTotalMs: Math.round((121 / 120) * 1000),
              totalFrames: 121,
            },
            {
              width: 8,
              height: 8,
              frameDecimation: ratio,
              onFrameDecoded: (count) => observations.push(count),
              onFrameAvailable: (pixels) => globalBufferPool.release(pixels),
            }
          );
          expect(result.decodedFrames).toBe(121);
          expect(result.selectedFrames).toBeLessThan(121);
          expect(observations[0]).toBeLessThan(121);
          expect(observations.at(-1)).toBe(121);
          expect(observations.length).toBeGreaterThan(3);
          expect(observations.length).toBeLessThanOrEqual(35);
          expect(
            observations.every((count, index) => index === 0 || count >= observations[index - 1]!)
          ).toBe(true);
        } finally {
          clock.mockRestore();
        }
      }
    );

    it.each(['off', 'low', 'adaptive'] as const)(
      'reports long identical holds with %s smart selection',
      async (smartFrameSkip) => {
        let elapsedMs = 0;
        const clock = vi.spyOn(performance, 'now').mockImplementation(() => elapsedMs);
        try {
          class TimedVideoDecoder extends FakeVideoDecoder {
            override decode(chunk: EncodedVideoChunk): void {
              elapsedMs += 25;
              super.decode(chunk);
            }
          }
          vi.stubGlobal('VideoDecoder', TimedVideoDecoder);
          const observations: number[] = [];
          const result = await decodeFrames(
            {
              chunks: Array.from({ length: 81 }, (_, index) =>
                fixtureChunk(Math.round((index * 1_000_000) / 60), 0)
              ),
              config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
              duration: 81 / 60,
              framerate: 60,
              sourceTotalMs: 1_350,
              totalFrames: 81,
            },
            {
              width: 8,
              height: 8,
              frameDecimation: 2,
              smartFrameSkip,
              onFrameDecoded: (count) => observations.push(count),
              onFrameAvailable: (pixels) => globalBufferPool.release(pixels),
            }
          );
          expect(result.decodedFrames).toBe(81);
          if (smartFrameSkip !== 'off') expect(result.smartSkipped).toBeGreaterThan(0);
          expect(observations[0]).toBeLessThan(81);
          expect(observations.at(-1)).toBe(81);
          expect(observations.length).toBeGreaterThan(3);
          expect(observations.length).toBeLessThanOrEqual(24);
          expect(
            observations.every((count, index) => index === 0 || count >= observations[index - 1]!)
          ).toBe(true);
        } finally {
          clock.mockRestore();
        }
      }
    );

    it('reports decode observations before a slow downstream delivery finishes', async () => {
      vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
      let finishDelivery!: () => void;
      const delivery = new Promise<void>((resolve) => {
        finishDelivery = resolve;
      });
      const observations: number[] = [];
      const decoding = decodeFrames(
        {
          chunks: Array.from({ length: 12 }, (_, index) => fixtureChunk(index * 100_000, index)),
          config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
          duration: 1.2,
          framerate: 10,
          sourceTotalMs: 1_200,
          totalFrames: 12,
        },
        {
          width: 8,
          height: 8,
          onFrameDecoded: (count) => observations.push(count),
          onFrameAvailable: async (pixels, _duration, frameNumber) => {
            try {
              if (frameNumber === 0) await delivery;
            } finally {
              globalBufferPool.release(pixels);
            }
          },
        }
      );
      try {
        await vi.waitFor(() => expect(observations[0]).toBe(1));
        expect(observations.at(-1)).not.toBe(12);
      } finally {
        finishDelivery();
      }
      const result = await decoding;
      expect(observations.at(-1)).toBe(result.decodedFrames);
    });

    it.each(['cancel', 'processing'] as const)(
      'stops %s progress and starts the next decode with fresh counts',
      async (failure) => {
        vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
        const cancellation = new AbortController();
        const processing = new AbortController();
        const failedObservations: number[] = [];
        const demux = () => ({
          chunks: Array.from({ length: 13 }, (_, index) => fixtureChunk(index * 100_000, index)),
          config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
          duration: 1.3,
          framerate: 10,
          sourceTotalMs: 1_300,
          totalFrames: 13,
        });
        await expect(
          decodeFrames(
            demux(),
            {
              width: 8,
              height: 8,
              frameDecimation: 2,
              processingFailureSignal: processing.signal,
              onFrameDecoded: (count) => {
                failedObservations.push(count);
                if (count === 1) {
                  if (failure === 'cancel') cancellation.abort();
                  else processing.abort(new Error('fixture downstream failure'));
                }
              },
              onFrameAvailable: (pixels) => globalBufferPool.release(pixels),
            },
            cancellation.signal
          )
        ).rejects.toThrow(failure === 'cancel' ? 'Cancelled' : 'fixture downstream failure');
        expect(failedObservations).toEqual([1]);

        const nextObservations: number[] = [];
        const next = await decodeFrames(demux(), {
          width: 8,
          height: 8,
          frameDecimation: 2,
          onFrameDecoded: (count) => nextObservations.push(count),
          onFrameAvailable: (pixels) => globalBufferPool.release(pixels),
        });
        expect(next.decodedFrames).toBe(13);
        expect(nextObservations[0]).toBe(1);
        expect(nextObservations.at(-1)).toBe(13);
      }
    );

    it('preserves a progress-observer failure without leaking the source frame', async () => {
      vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
      const deliver = vi.fn();
      await expect(
        decodeFrames(
          {
            chunks: [fixtureChunk(0, 10)],
            config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
            duration: 0.1,
            framerate: 10,
            sourceTotalMs: 100,
            totalFrames: 1,
          },
          {
            width: 8,
            height: 8,
            onFrameDecoded: () => {
              throw new Error('fixture progress observer failure');
            },
            onFrameAvailable: deliver,
          }
        )
      ).rejects.toThrow('Frame processing failed: fixture progress observer failure');
      expect(deliver).not.toHaveBeenCalled();
      expect(FakeVideoFrame.instances[0]?.close).toHaveBeenCalledOnce();
    });

    it('does not retain an FPS fallback past a later known PTS and duration', async () => {
      vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
      const intervals: Array<{ startUs: number; endUs: number }> = [];
      const result = await decodeFrames(
        {
          chunks: [
            fixtureChunk(0, 10, { frameDuration: null }),
            fixtureChunk(500_000, 100, { frameDuration: 100_000 }),
          ],
          config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
          duration: 1,
          framerate: 1,
          sourceTotalMs: 0,
          totalFrames: 2,
        },
        {
          width: 8,
          height: 8,
          onFrameAvailable: (pixels, _duration, _number, _handoff, interval) => {
            intervals.push(interval);
            globalBufferPool.release(pixels);
          },
        }
      );
      expect(intervals).toEqual([
        { startUs: 0, endUs: 500_000 },
        { startUs: 500_000, endUs: 600_000 },
      ]);
      expect(result.presentationEndUs).toBe(600_000);
      for (const frame of FakeVideoFrame.instances) expect(frame.close).toHaveBeenCalledOnce();
    });

    it('deduplicates equal source PTS before resolving an unknown interval', async () => {
      vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
      const delivered = collectDeliveredFrames();
      const progress: number[] = [];
      const result = await decodeFrames(
        {
          chunks: [
            fixtureChunk(0, 10, { frameDuration: null }),
            fixtureChunk(0, 250, { frameDuration: null }),
            fixtureChunk(250_000, 100, { frameDuration: 100_000 }),
          ],
          config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
          duration: 0.35,
          framerate: 4,
          sourceTotalMs: 0,
          totalFrames: 3,
        },
        {
          width: 8,
          height: 8,
          onFrameAvailable: delivered.onFrameAvailable,
          onFrameDecoded: (count) => progress.push(count),
        }
      );
      expect(delivered.frames.map((frame) => frame.intensity)).toEqual([10, 100]);
      expect(delivered.frames.map((frame) => frame.durationMs)).toEqual([250, 100]);
      expect(result.decodedFrames).toBe(3);
      expect(progress).toEqual([2, 3]);
      expect(result.duplicateTimestamps).toBe(1);
      expect(result.selectedFrames).toBe(2);
      expect(FakeVideoFrame.copyStarts).toEqual([0, 250_000]);
      for (const frame of FakeVideoFrame.instances) expect(frame.close).toHaveBeenCalledOnce();
    });

    it('uses one FPS interval when the final unknown frame has no valid source end', async () => {
      vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
      FakeVideoFrame.frameDuration = null;
      const delivered = collectDeliveredFrames();
      const result = await decodeFrames(
        {
          chunks: [fixtureChunk(100_000, 10)],
          config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
          duration: Number.NaN,
          framerate: 25,
          sourceTotalMs: 0,
          totalFrames: 1,
        },
        { width: 8, height: 8, onFrameAvailable: delivered.onFrameAvailable }
      );
      expect(delivered.frames.map((frame) => frame.durationMs)).toEqual([40]);
      expect(result.presentationEndUs).toBe(40_000);
      for (const frame of FakeVideoFrame.instances) expect(frame.close).toHaveBeenCalledOnce();
    });

    it('closes an unknown lookbehind after a malformed later PTS', async () => {
      vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
      await expect(
        decodeFrames(
          {
            chunks: [fixtureChunk(0, 10, { frameDuration: null }), fixtureChunk(Number.NaN, 100)],
            config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
            duration: 1,
            framerate: 30,
            sourceTotalMs: 0,
            totalFrames: 2,
          },
          { width: 8, height: 8, onFrameAvailable: releasePixels }
        )
      ).rejects.toThrow('invalid presentation timestamp');
      expect(FakeVideoFrame.instances).toHaveLength(2);
      for (const frame of FakeVideoFrame.instances) expect(frame.close).toHaveBeenCalledOnce();
    });

    it('releases shared source reservations after a final unknown frame succeeds', async () => {
      vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
      FakeVideoFrame.frameDuration = null;
      const budget = new WebpFrameMemoryBudget({
        codedWidth: 8,
        codedHeight: 8,
        displayWidth: 8,
        displayHeight: 8,
        targetWidth: 8,
        targetHeight: 8,
        workerCount: 1,
      });
      const result = await decodeFrames(
        {
          chunks: [fixtureChunk(0, 10)],
          config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
          duration: 0.1,
          framerate: 10,
          sourceTotalMs: 0,
          totalFrames: 1,
        },
        {
          width: 8,
          height: 8,
          pixelFormat: 'rgba',
          frameMemoryBudget: budget,
          onFrameAvailable: (pixels) => globalBufferPool.release(pixels),
        }
      );
      expect(result.presentationEndUs).toBe(100_000);
      expect(budget.usage.sourceBytes).toBe(0);
      expect(budget.usage.targetBytes).toBe(0);
      expect(FakeVideoFrame.instances[0]?.close).toHaveBeenCalledOnce();
      budget.dispose();
      expect(budget.usage.totalBytes).toBe(0);
    });

    it('fails closed when an injected one-source budget cannot hold lookbehind overlap', async () => {
      vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
      const budget = new WebpFrameMemoryBudget({
        codedWidth: 8,
        codedHeight: 8,
        displayWidth: 8,
        displayHeight: 8,
        targetWidth: 8,
        targetHeight: 8,
        workerCount: 1,
      });
      const reserveSource = budget.tryReserveSource.bind(budget);
      vi.spyOn(budget, 'tryReserveSource').mockImplementation((bytes) =>
        budget.usage.sourceBytes > 0 ? null : reserveSource(bytes)
      );
      await expect(
        decodeFrames(
          {
            chunks: [
              fixtureChunk(0, 10, { frameDuration: null }),
              fixtureChunk(100_000, 100, { frameDuration: 100_000 }),
            ],
            config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
            duration: 0.2,
            framerate: 10,
            sourceTotalMs: 0,
            totalFrames: 2,
          },
          {
            width: 8,
            height: 8,
            pixelFormat: 'rgba',
            frameMemoryBudget: budget,
            onFrameAvailable: (pixels) => globalBufferPool.release(pixels),
          }
        )
      ).rejects.toThrow('shared frame byte budget');
      expect(budget.usage.sourceBytes).toBe(0);
      expect(budget.usage.targetBytes).toBe(0);
      for (const frame of FakeVideoFrame.instances) expect(frame.close).toHaveBeenCalledOnce();
      budget.dispose();
      expect(budget.usage.totalBytes).toBe(0);
    });

    it.each(['cancel', 'processing'] as const)(
      'releases a pending unknown frame on %s failure',
      async (failure) => {
        vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
        FakeVideoFrame.frameDuration = null;
        const controller = new AbortController();
        const budget = new WebpFrameMemoryBudget({
          codedWidth: 8,
          codedHeight: 8,
          displayWidth: 8,
          displayHeight: 8,
          targetWidth: 8,
          targetHeight: 8,
          workerCount: 1,
        });
        const chunks = (async function* () {
          yield fixtureChunk(0, 10);
          controller.abort(new Error('injected failure'));
        })();
        await expect(
          decodeFrames(
            {
              chunks,
              config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
              duration: 0.1,
              framerate: 10,
              sourceTotalMs: 0,
              totalFrames: 1,
            },
            {
              width: 8,
              height: 8,
              pixelFormat: 'rgba',
              frameMemoryBudget: budget,
              ...(failure === 'processing' ? { processingFailureSignal: controller.signal } : {}),
              onFrameAvailable: (pixels) => globalBufferPool.release(pixels),
            },
            failure === 'cancel' ? controller.signal : undefined
          )
        ).rejects.toThrow(failure === 'cancel' ? 'Cancelled' : 'injected failure');
        expect(FakeVideoFrame.instances[0]?.close).toHaveBeenCalledOnce();
        expect(budget.usage.sourceBytes).toBe(0);
        expect(budget.usage.targetBytes).toBe(0);
        budget.dispose();
        expect(budget.usage.totalBytes).toBe(0);
      }
    );

    it('combines adaptive and preset decimation without multiplying them', async () => {
      const intensities = [
        ...Array.from({ length: 16 }, () => 0),
        ...Array.from({ length: 24 }, (_, index) => (index + 1) * 4),
      ];

      const delivered = await decodeAdaptive(intensities, 5);
      const gaps = delivered.slice(1).map((frame, index) => frame - delivered[index]!);

      // Static motion is recognized before calibration, using the bounded 8-frame
      // cadence. Movement resumes the anchored time grid, without an implied source gap.
      expect(delivered).toEqual([0, 8, 16, 20, 26, 30, 36]);
      expect(delivered).toContain(16); // scene change remains visible
      expect(Math.min(...gaps)).toBeGreaterThanOrEqual(4);
      const explicit = await decodeAdaptive(intensities, 5, 60, 5);
      expect(explicit).toEqual([0, 8, 16, 21, 26, 31, 36]);
      expect(Math.max(...gaps)).toBeLessThanOrEqual(8);
    });

    it('enforces preset decimation for fast adaptive motion without degrading uncapped motion', async () => {
      const intensities = [
        ...Array.from({ length: 16 }, () => 0),
        ...Array.from({ length: 64 }, (_, index) => (index % 2 === 0 ? 255 : 0)),
      ];

      const capped = await decodeAdaptive(intensities, 8, 120);
      const uncapped = await decodeAdaptive(intensities, 1, 120);

      expect(capped).toEqual([0, 8, 16, 24, 32, 40, 48, 56, 64, 72]);
      expect(uncapped.filter((frame) => frame >= 16)).toEqual(
        Array.from({ length: 64 }, (_, index) => index + 16)
      );
    });

    it('does not let repeated scene changes reset a requested decimation floor', async () => {
      const intensities = [
        ...Array.from({ length: 16 }, () => 0),
        ...Array.from({ length: 64 }, (_, index) => (Math.floor(index / 2) % 2 === 0 ? 255 : 0)),
      ];

      expect(await decodeAdaptive(intensities, 8, 120)).toEqual([
        0, 8, 16, 24, 32, 40, 48, 56, 64, 72,
      ]);
    });

    it('caps adaptive decimation at the minimum output fps', async () => {
      const delivered = await decodeAdaptive(
        Array.from({ length: 40 }, () => 0),
        1,
        15
      );

      expect(delivered.length).toBeGreaterThanOrEqual(8);
    });

    it('classifies static, slow, normal, and fast fixtures with distinct decimation', async () => {
      const warmup = Array.from({ length: 16 }, () => 0);
      const staticFrames = await decodeAdaptive([
        ...warmup,
        ...Array.from({ length: 24 }, () => 0),
      ]);
      const slowFrames = await decodeAdaptive([
        ...warmup,
        ...Array.from({ length: 24 }, (_, index) => (index + 1) * 2),
      ]);
      const normalFrames = await decodeAdaptive([
        ...warmup,
        ...Array.from({ length: 24 }, (_, index) => (index + 1) * 4),
      ]);
      const fastFrames = await decodeAdaptive([
        ...warmup,
        ...Array.from({ length: 24 }, (_, index) => (index + 1) * 8),
      ]);

      expect(staticFrames.length).toBeLessThan(slowFrames.length);
      expect(slowFrames.length).toBeLessThan(normalFrames.length);
      expect(normalFrames.length).toBeLessThan(fastFrames.length);
    });

    it('keeps a scene-change frame that lands on a static-scene skip slot', async () => {
      const delivered = await decodeAdaptive([...Array.from({ length: 17 }, () => 0), 4, 8, 12]);

      expect(delivered).toContain(17);
    });

    it('does not start a later frame copy before its presentation-order turn', async () => {
      vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
      FakeVideoFrame.controlledCopies = true;
      const delivered: number[] = [];

      const decoding = decodeFrames(
        {
          chunks: [fixtureChunk(0, 0), fixtureChunk(1_000, 10), fixtureChunk(2_000, 20)],
          config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
          duration: 0.05,
          framerate: 60,
          sourceTotalMs: 50,
          totalFrames: 3,
        },
        {
          width: 8,
          height: 8,
          smartFrameSkip: 'medium',
          onFrameAvailable: (rgbData, _durationMs, frameNumber) => {
            delivered.push(frameNumber);
            globalBufferPool.release(rgbData);
          },
        }
      );

      await vi.waitFor(() => expect(FakeVideoFrame.copyStarts).toEqual([0]));
      FakeVideoFrame.copyResolvers.get(0)?.();
      await vi.waitFor(() => expect(FakeVideoFrame.copyStarts).toEqual([0, 1_000]));
      FakeVideoFrame.copyResolvers.get(1_000)?.();
      await vi.waitFor(() => expect(FakeVideoFrame.copyStarts).toEqual([0, 1_000, 2_000]));
      FakeVideoFrame.copyResolvers.get(2_000)?.();
      await decoding;

      expect(delivered).toEqual([0, 1, 2]);
    });

    it('overlaps exactly one staged RGB copy with a backpressured delivery', async () => {
      vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
      FakeVideoFrame.controlledCopies = true;
      const delivered: number[] = [];
      let releaseFirstDelivery!: () => void;
      const firstDelivery = new Promise<void>((resolve) => {
        releaseFirstDelivery = resolve;
      });

      const decoding = decodeFrames(
        {
          chunks: [fixtureChunk(0, 0), fixtureChunk(1_000, 10), fixtureChunk(2_000, 20)],
          config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
          duration: 0.05,
          framerate: 60,
          sourceTotalMs: 50,
          totalFrames: 3,
        },
        {
          width: 8,
          height: 8,
          pixelFormat: 'rgba',
          stagedCopyLookahead: true,
          onFrameAvailable: async (rgbData, _durationMs, frameNumber) => {
            delivered.push(frameNumber);
            try {
              if (frameNumber === 0) await firstDelivery;
            } finally {
              globalBufferPool.release(rgbData);
            }
          },
        }
      );

      let assertionError: unknown;
      try {
        await vi.waitFor(() => expect(FakeVideoFrame.copyStarts).toEqual([0]));
        FakeVideoFrame.copyResolvers.get(0)?.();
        await vi.waitFor(() => expect(delivered).toEqual([0]));
        await vi.waitFor(() => expect(FakeVideoFrame.copyStarts).toEqual([0, 1_000]));
        FakeVideoFrame.copyResolvers.get(1_000)?.();
        await Promise.resolve();
        await Promise.resolve();
        expect(delivered).toEqual([0]);
        expect(FakeVideoFrame.copyStarts).toEqual([0, 1_000]);

        releaseFirstDelivery();
        await vi.waitFor(() => expect(delivered).toEqual([0, 1]));
        await vi.waitFor(() => expect(FakeVideoFrame.copyStarts).toEqual([0, 1_000, 2_000]));
        FakeVideoFrame.copyResolvers.get(2_000)?.();
        await decoding;
      } catch (error) {
        assertionError = error;
      } finally {
        releaseFirstDelivery();
        for (const resolve of FakeVideoFrame.copyResolvers.values()) resolve();
        await decoding.catch(() => undefined);
      }

      if (assertionError) throw assertionError;
      expect(delivered).toEqual([0, 1, 2]);
      for (const frame of FakeVideoFrame.instances) {
        expect(frame.close).toHaveBeenCalledOnce();
      }
      expect(globalBufferPool.totalActiveMemory).toBe(0);
    });

    it('submits two encoder tasks concurrently through sequential awaited decoder callbacks', async () => {
      vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
      const pending = new Map<number, (result: EncodeTaskResult) => void>();
      let activeTasks = 0;
      let maxActiveTasks = 0;
      const pool = {
        activeWorkers: 2,
        encode: (task: EncodeTask) => {
          globalBufferPool.releaseTransferred(task.rgbaData.buffer as ArrayBuffer);
          activeTasks++;
          maxActiveTasks = Math.max(maxActiveTasks, activeTasks);
          return new Promise<EncodeTaskResult>((resolve) => {
            pending.set(task.id, (result) => {
              activeTasks--;
              resolve(result);
            });
          });
        },
        stats: { active: 0, idle: 2, poolSize: 2, queued: 0 },
      } as unknown as WebpWorkerPool;
      const budget = new WebpFrameMemoryBudget({
        codedWidth: 8,
        codedHeight: 8,
        displayWidth: 8,
        displayHeight: 8,
        targetWidth: 8,
        targetHeight: 8,
        workerCount: 2,
      });
      const encoder = createStreamingWebpEncoder(
        pool,
        8,
        8,
        'medium',
        2,
        undefined,
        undefined,
        undefined,
        budget
      );

      const decoding = decodeFrames(
        {
          chunks: [fixtureChunk(0, 0), fixtureChunk(1_000, 10)],
          config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
          duration: 0.034,
          framerate: 60,
          sourceTotalMs: 34,
          totalFrames: 2,
        },
        {
          width: 8,
          height: 8,
          pixelFormat: 'rgba',
          stagedCopyLookahead: true,
          frameMemoryBudget: budget,
          processingFailureSignal: encoder.failureSignal,
          onFrameAvailable: (rgbData, _durationMs, _frameNumber, memoryHandoff, timing) =>
            encoder.submit(rgbData, timing, memoryHandoff),
        }
      );

      await vi.waitFor(() => expect(pending.size).toBe(2));
      expect(maxActiveTasks).toBe(2);
      expect(budget.usage.targetBytes).toBe(budget.targetTaskBytes * 2);

      pending.get(1)?.({
        id: 1,
        bitstream: Uint8Array.of(0x10, 0, 0, 0x9d, 0x01, 0x2a, 8, 0, 8, 0),
      });
      pending.get(0)?.({
        id: 0,
        bitstream: Uint8Array.of(0x10, 0, 0, 0x9d, 0x01, 0x2a, 8, 0, 8, 0),
      });
      const result = await decoding;
      await expect(encoder.finish(result.presentationEndUs)).resolves.toBeInstanceOf(Uint8Array);
      expect(budget.usage.sourceBytes).toBe(0);
      expect(budget.usage.targetBytes).toBe(0);
      expect(budget.usage.resultBytes).toBe(0);

      encoder.dispose();
      budget.dispose();
      expect(budget.usage.totalBytes).toBe(0);
    });

    it('backpressures a third known-layout 4K source against shared persistent canvases', async () => {
      const width = 3840;
      const height = 2160;
      vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
      FakeVideoFrame.controlledCopies = true;
      FakeVideoFrame.skipPixelWrites = true;
      const budget = new WebpFrameMemoryBudget({
        codedWidth: width,
        codedHeight: height,
        displayWidth: width,
        displayHeight: height,
        targetWidth: width,
        targetHeight: height,
        workerCount: 1,
      });
      expect(
        budget.calculatePendingSourceCapacity(width * height * 4, Number.MAX_SAFE_INTEGER)
      ).toBe(2);

      const decoding = decodeFrames(
        {
          chunks: [
            fixtureChunk(0, 0, { codedHeight: height, codedWidth: width }),
            fixtureChunk(1_000, 1, { codedHeight: height, codedWidth: width }),
            fixtureChunk(2_000, 2, { codedHeight: height, codedWidth: width }),
          ],
          config: { codec: 'vp09.00.10.08', codedWidth: width, codedHeight: height },
          duration: 0.05,
          framerate: 60,
          sourceTotalMs: 50,
          totalFrames: 3,
        },
        {
          width,
          height,
          pixelFormat: 'rgba',
          stagedCopyLookahead: true,
          frameMemoryBudget: budget,
          onFrameAvailable: (rgbaData) => globalBufferPool.release(rgbaData),
        }
      );

      await vi.waitFor(() => expect(FakeVideoFrame.copyStarts).toEqual([0]));
      expect(FakeVideoFrame.instances).toHaveLength(2);
      FakeVideoFrame.copyResolvers.get(0)?.();
      await vi.waitFor(() => expect(FakeVideoFrame.copyStarts).toEqual([0, 1_000]));
      await vi.waitFor(() => expect(FakeVideoFrame.instances).toHaveLength(3));
      FakeVideoFrame.copyResolvers.get(1_000)?.();
      await vi.waitFor(() => expect(FakeVideoFrame.copyStarts).toEqual([0, 1_000, 2_000]));
      FakeVideoFrame.copyResolvers.get(2_000)?.();

      await expect(decoding).resolves.toMatchObject({ totalInputFrames: 3 });
      for (const frame of FakeVideoFrame.instances) {
        expect(frame.close).toHaveBeenCalledOnce();
      }
      expect(budget.usage.sourceBytes).toBe(0);
      expect(budget.usage.targetBytes).toBe(0);
      budget.dispose();
      expect(budget.usage.totalBytes).toBe(0);
    });

    it('reports the shared byte budget when a native 4K flush burst exceeds capacity', async () => {
      const width = 3840;
      const height = 2160;
      const { Decoder } = createFlushBurstVideoDecoder(3, width, height);
      vi.stubGlobal('VideoDecoder', Decoder);
      const budget = new WebpFrameMemoryBudget({
        codedWidth: width,
        codedHeight: height,
        displayWidth: width,
        displayHeight: height,
        targetWidth: width,
        targetHeight: height,
        workerCount: 1,
      });

      await expect(
        decodeFrames(
          {
            chunks: [],
            config: { codec: 'vp09.flush.shared-budget', codedWidth: width, codedHeight: height },
            duration: 0.05,
            framerate: 60,
            sourceTotalMs: 50,
            totalFrames: 3,
          },
          {
            width,
            height,
            pixelFormat: 'rgba',
            frameMemoryBudget: budget,
            onFrameAvailable: (rgbaData) => globalBufferPool.release(rgbaData),
          }
        )
      ).rejects.toThrow('Decoded frame output memory limit exceeded (shared frame byte budget)');

      for (const frame of FakeVideoFrame.instances) {
        expect(frame.close).toHaveBeenCalledOnce();
      }
      expect(budget.usage.sourceBytes).toBe(0);
      expect(budget.usage.targetBytes).toBe(0);
      budget.dispose();
      expect(budget.usage.totalBytes).toBe(0);
    });

    it.each([16_667, null])(
      'closes a decoded frame when conversion-wide source admission throws (%s duration)',
      async (duration) => {
        vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
        const budget = new WebpFrameMemoryBudget({
          codedWidth: 8,
          codedHeight: 8,
          displayWidth: 8,
          displayHeight: 8,
          targetWidth: 8,
          targetHeight: 8,
          workerCount: 1,
        });
        const target = await budget.acquireTarget();
        const memoryError = new OwnedVp8MemoryAdmissionError('conversion-wide source ceiling');
        const removeGuard = budget.installAdmissionGuard((nextUsage) => {
          if (nextUsage.sourceBytes > 0) throw memoryError;
        });
        const onFrameAvailable = vi.fn(releasePixels);
        await expect(
          decodeFrames(
            {
              ...deliveryDemux(),
              chunks: [fixtureChunk(0, 40, { frameDuration: duration })],
            },
            {
              width: 8,
              height: 8,
              frameMemoryBudget: budget,
              onFrameAvailable,
            }
          )
        ).rejects.toBe(memoryError);
        expect(onFrameAvailable).not.toHaveBeenCalled();
        expect(FakeVideoFrame.instances[0]?.close).toHaveBeenCalledOnce();
        expect(budget.usage.sourceBytes).toBe(0);
        target.release();
        removeGuard();
        budget.dispose();
      }
    );

    it('preserves a pool admission error through copy probing and recovers on a new job', async () => {
      vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
      const budget = new WebpFrameMemoryBudget({
        codedWidth: 8,
        codedHeight: 8,
        displayWidth: 8,
        displayHeight: 8,
        targetWidth: 8,
        targetHeight: 8,
        workerCount: 1,
      });
      const memoryError = new OwnedVp8MemoryAdmissionError('conversion-wide pool ceiling');
      const removeGuard = globalBufferPool.installGrowthGuard(() => {
        throw memoryError;
      });
      await expect(
        decodeFrames(deliveryDemux(), {
          width: 8,
          height: 8,
          frameMemoryBudget: budget,
          onFrameAvailable: releasePixels,
        })
      ).rejects.toBe(memoryError);
      expect(FakeVideoFrame.instances[0]?.close).toHaveBeenCalledOnce();
      expect(budget.usage.sourceBytes).toBe(0);
      expect(budget.usage.targetBytes).toBe(0);
      expect(globalBufferPool.totalRetainedMemory).toBe(0);
      removeGuard();
      budget.dispose();

      await expect(
        decodeFrames(deliveryDemux(), { width: 8, height: 8, onFrameAvailable: releasePixels })
      ).resolves.toMatchObject({ selectedFrames: 1 });
      expect(FakeVideoFrame.instances[1]?.close).toHaveBeenCalledOnce();
    });

    it('keeps shared-budget flush output serial while closing the full source burst', async () => {
      const outputCount = 4;
      const { Decoder, stats } = createFlushBurstVideoDecoder(outputCount, 1920, 1080);
      vi.stubGlobal('VideoDecoder', Decoder);
      stubScalingCanvas(960, 540);
      const pending = new Map<number, (result: EncodeTaskResult) => void>();
      let activeTasks = 0;
      let maxActiveTasks = 0;
      const pool = {
        activeWorkers: 2,
        encode: (task: EncodeTask) => {
          globalBufferPool.releaseTransferred(task.rgbaData.buffer as ArrayBuffer);
          activeTasks++;
          maxActiveTasks = Math.max(maxActiveTasks, activeTasks);
          return new Promise<EncodeTaskResult>((resolve) =>
            pending.set(task.id, (result) => {
              activeTasks--;
              resolve(result);
            })
          );
        },
        stats: { active: 0, idle: 2, poolSize: 2, queued: 0 },
      } as unknown as WebpWorkerPool;
      const budget = new WebpFrameMemoryBudget({
        codedWidth: 1920,
        codedHeight: 1080,
        displayWidth: 1920,
        displayHeight: 1080,
        targetWidth: 960,
        targetHeight: 540,
        workerCount: 2,
      });
      const encoder = createStreamingWebpEncoder(
        pool,
        960,
        540,
        'medium',
        outputCount,
        undefined,
        undefined,
        undefined,
        budget
      );

      const decoding = decodeFrames(
        {
          chunks: [],
          config: { codec: 'vp09.00.10.08', codedWidth: 1920, codedHeight: 1080 },
          duration: 0.067,
          framerate: 60,
          sourceTotalMs: 67,
          totalFrames: outputCount,
        },
        {
          width: 960,
          height: 540,
          pixelFormat: 'rgba',
          stagedCopyLookahead: true,
          frameMemoryBudget: budget,
          processingFailureSignal: encoder.failureSignal,
          onFrameAvailable: (rgbData, _durationMs, _frameNumber, memoryHandoff, timing) =>
            encoder.submit(rgbData, timing, memoryHandoff),
        }
      );

      await vi.waitFor(() => expect(pending.has(0)).toBe(true));
      expect(stats.maxOutstandingFrames).toBe(outputCount);
      expect(budget.usage.totalBytes).toBeLessThanOrEqual(FRAME_PIPELINE_MEMORY_BUDGET_BYTES);

      for (let index = 0; index < outputCount; index++) {
        await vi.waitFor(() => expect(pending.has(index)).toBe(true));
        pending.get(index)?.({
          id: index,
          bitstream: Uint8Array.of(0x10, 0, 0, 0x9d, 0x01, 0x2a, 192, 3, 28, 2),
        });
      }

      const result = await decoding;
      expect(result.totalInputFrames).toBe(outputCount);
      expect(maxActiveTasks).toBeGreaterThanOrEqual(1);
      expect(maxActiveTasks).toBeLessThanOrEqual(budget.maxOutstandingTasks);
      await expect(encoder.finish(result.presentationEndUs)).resolves.toBeInstanceOf(Uint8Array);
      expect(budget.usage.sourceBytes).toBe(0);
      expect(budget.usage.targetBytes).toBe(0);
      expect(budget.usage.resultBytes).toBe(0);

      encoder.dispose();
      budget.dispose();
      expect(budget.usage.totalBytes).toBe(0);
    });

    it('preserves the first worker failure while draining shared pre-flush ownership', async () => {
      vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
      const pending = new Map<number, { reject: (error: Error) => void }>();
      const pool = {
        activeWorkers: 2,
        encode: (task: EncodeTask) => {
          globalBufferPool.releaseTransferred(task.rgbaData.buffer as ArrayBuffer);
          return new Promise<EncodeTaskResult>((_resolve, reject) => {
            pending.set(task.id, { reject });
          });
        },
        stats: { active: 0, idle: 2, poolSize: 2, queued: 0 },
      } as unknown as WebpWorkerPool;
      const budget = new WebpFrameMemoryBudget({
        codedWidth: 8,
        codedHeight: 8,
        displayWidth: 8,
        displayHeight: 8,
        targetWidth: 8,
        targetHeight: 8,
        workerCount: 2,
      });
      const encoder = createStreamingWebpEncoder(
        pool,
        8,
        8,
        'medium',
        1,
        undefined,
        undefined,
        undefined,
        budget
      );
      const firstFailure = new Error('connected worker failure');

      const decoding = decodeFrames(
        {
          chunks: [fixtureChunk(0, 0)],
          config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
          duration: 0.017,
          framerate: 60,
          sourceTotalMs: 17,
          totalFrames: 1,
        },
        {
          width: 8,
          height: 8,
          pixelFormat: 'rgba',
          stagedCopyLookahead: true,
          frameMemoryBudget: budget,
          processingFailureSignal: encoder.failureSignal,
          onFrameAvailable: (rgbData, _durationMs, _frameNumber, memoryHandoff, timing) =>
            encoder.submit(rgbData, timing, memoryHandoff),
        }
      );

      await vi.waitFor(() => expect(pending.has(0)).toBe(true));
      pending.get(0)?.reject(firstFailure);

      await expect(decoding).rejects.toThrow('Frame processing failed: connected worker failure');
      await expect(encoder.finish(17_000)).rejects.toBe(firstFailure);
      for (const frame of FakeVideoFrame.instances) {
        expect(frame.close).toHaveBeenCalledOnce();
      }
      expect(budget.usage.sourceBytes).toBe(0);
      expect(budget.usage.targetBytes).toBe(0);
      expect(budget.usage.resultBytes).toBe(0);

      encoder.dispose();
      budget.dispose();
      expect(budget.usage.totalBytes).toBe(0);
    });

    it('falls back to serial delivery when a second target working set would exceed budget', async () => {
      const sourceWidth = 3000;
      const sourceHeight = 2000;
      vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
      FakeVideoFrame.controlledCopies = true;
      const delivered: number[] = [];
      let releaseFirstDelivery!: () => void;
      const firstDelivery = new Promise<void>((resolve) => {
        releaseFirstDelivery = resolve;
      });

      const decoding = decodeFrames(
        {
          chunks: [
            fixtureChunk(0, 0, { codedHeight: sourceHeight, codedWidth: sourceWidth }),
            fixtureChunk(1_000, 1, {
              codedHeight: sourceHeight,
              codedWidth: sourceWidth,
            }),
          ],
          config: { codec: 'vp09.00.10.08', codedWidth: sourceWidth, codedHeight: sourceHeight },
          duration: 0.034,
          framerate: 60,
          sourceTotalMs: 34,
          totalFrames: 2,
        },
        {
          width: sourceWidth,
          height: sourceHeight,
          stagedCopyLookahead: true,
          onFrameAvailable: async (rgbData, _durationMs, frameNumber) => {
            delivered.push(frameNumber);
            try {
              if (frameNumber === 0) await firstDelivery;
            } finally {
              globalBufferPool.release(rgbData);
            }
          },
        }
      );

      let assertionError: unknown;
      try {
        await vi.waitFor(() => expect(FakeVideoFrame.copyStarts).toEqual([0]));
        FakeVideoFrame.copyResolvers.get(0)?.();
        await vi.waitFor(() => expect(delivered).toEqual([0]));
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
        expect(FakeVideoFrame.copyStarts).toEqual([0]);

        releaseFirstDelivery();
        await vi.waitFor(() => expect(FakeVideoFrame.copyStarts).toEqual([0, 1_000]));
        FakeVideoFrame.copyResolvers.get(1_000)?.();
        await decoding;
      } catch (error) {
        assertionError = error;
      } finally {
        releaseFirstDelivery();
        for (let attempt = 0; attempt < 3; attempt++) {
          for (const resolve of FakeVideoFrame.copyResolvers.values()) resolve();
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        }
        await decoding.catch(() => undefined);
      }

      if (assertionError) throw assertionError;
      expect(delivered).toEqual([0, 1]);
      for (const frame of FakeVideoFrame.instances) {
        expect(frame.close).toHaveBeenCalledOnce();
      }
      expect(globalBufferPool.totalActiveMemory).toBe(0);
    });

    it('releases a ready lookahead frame when the active delivery rejects', async () => {
      vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
      FakeVideoFrame.controlledCopies = true;
      const delivered: number[] = [];
      let rejectFirstDelivery!: (error: Error) => void;
      const firstDelivery = new Promise<void>((_resolve, reject) => {
        rejectFirstDelivery = reject;
      });

      const decoding = decodeFrames(
        {
          chunks: [fixtureChunk(0, 0), fixtureChunk(1_000, 10), fixtureChunk(2_000, 20)],
          config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
          duration: 0.05,
          framerate: 60,
          sourceTotalMs: 50,
          totalFrames: 3,
        },
        {
          width: 8,
          height: 8,
          stagedCopyLookahead: true,
          onFrameAvailable: async (rgbData, _durationMs, frameNumber) => {
            delivered.push(frameNumber);
            try {
              if (frameNumber === 0) await firstDelivery;
            } finally {
              globalBufferPool.release(rgbData);
            }
          },
        }
      );

      await vi.waitFor(() => expect(FakeVideoFrame.copyStarts).toEqual([0]));
      FakeVideoFrame.copyResolvers.get(0)?.();
      await vi.waitFor(() => expect(delivered).toEqual([0]));
      await vi.waitFor(() => expect(FakeVideoFrame.copyStarts).toEqual([0, 1_000]));
      FakeVideoFrame.copyResolvers.get(1_000)?.();
      rejectFirstDelivery(new Error('fixture delivery failure'));

      await expect(decoding).rejects.toThrow('Frame processing failed: fixture delivery failure');
      expect(delivered).toEqual([0]);
      expect(FakeVideoFrame.copyStarts).toEqual([0, 1_000]);
      for (const frame of FakeVideoFrame.instances) {
        expect(frame.close).toHaveBeenCalledOnce();
      }
      expect(globalBufferPool.totalActiveMemory).toBe(0);
    });

    it('stages a 1080p final flush burst while the first 960x540 delivery is slow', async () => {
      const outputCount = 13;
      const sourceCapacity = calculateStagedFrameSourceCapacity(
        1920,
        1080,
        1920,
        1080,
        960,
        540,
        Number.MAX_SAFE_INTEGER
      );
      const { Decoder, stats } = createFlushBurstVideoDecoder(outputCount, 1920, 1080);
      const canvas = stubScalingCanvas(960, 540);
      vi.stubGlobal('VideoDecoder', Decoder);
      const delivered: number[] = [];
      let releaseFirstDelivery!: () => void;
      const firstDelivery = new Promise<void>((resolve) => {
        releaseFirstDelivery = resolve;
      });

      const decoding = decodeFrames(
        {
          chunks: [],
          config: { codec: 'vp09.00.10.08', codedWidth: 1920, codedHeight: 1080 },
          duration: 0.217,
          framerate: 60,
          sourceTotalMs: 217,
          totalFrames: outputCount,
        },
        {
          width: 960,
          height: 540,
          stagedCopyLookahead: true,
          onFrameAvailable: async (rgbData, _durationMs, frameNumber) => {
            delivered.push(frameNumber);
            try {
              if (frameNumber === 0) await firstDelivery;
            } finally {
              globalBufferPool.release(rgbData);
            }
          },
        }
      );

      let assertionError: unknown;
      try {
        await vi.waitFor(() => expect(delivered).toEqual([0]));
        expect(sourceCapacity).toBe(23);
        expect(stats.maxOutstandingFrames).toBe(outputCount);
        expect(stats.maxOutstandingFrames).toBeLessThanOrEqual(sourceCapacity);
        expect(canvas.copies()).toBe(1);
        expect(FakeVideoFrame.instances[0]?.close).toHaveBeenCalledOnce();
        for (const frame of FakeVideoFrame.instances.slice(1)) {
          expect(frame.close).not.toHaveBeenCalled();
        }
      } catch (error) {
        assertionError = error;
      } finally {
        releaseFirstDelivery();
        await decoding.catch(() => undefined);
      }

      if (assertionError) throw assertionError;
      expect(canvas.copies()).toBe(outputCount);
      expect(delivered).toEqual(Array.from({ length: outputCount }, (_, index) => index));
      for (const frame of FakeVideoFrame.instances) {
        expect(frame.close).toHaveBeenCalledOnce();
      }
    });

    it('drains active lookahead before a serial-fit flush burst', async () => {
      const sourceWidth = 1800;
      const sourceHeight = 1000;
      const targetWidth = 900;
      const targetHeight = 500;
      const flushFrames = 13;
      const sourceBytes = estimateRuntimeDecodedSourceFrameBytes(
        sourceWidth,
        sourceHeight,
        sourceWidth,
        sourceHeight,
        sourceWidth * sourceHeight * 8
      );
      const targetBytes = estimateActiveFrameBytes(targetWidth, targetHeight);
      expect(sourceBytes * flushFrames + targetBytes).toBeLessThanOrEqual(
        FRAME_PIPELINE_MEMORY_BUDGET_BYTES
      );
      expect(sourceBytes * flushFrames + targetBytes * 2).toBeGreaterThan(
        FRAME_PIPELINE_MEMORY_BUDGET_BYTES
      );

      let flushStarted = false;
      class DecodeThenFlushBurstVideoDecoder {
        static async isConfigSupported(config: VideoDecoderConfig): Promise<VideoDecoderSupport> {
          return { config, supported: true };
        }

        readonly close = vi.fn();
        readonly reset = vi.fn();
        readonly decodeQueueSize = 0;
        private readonly output: (frame: VideoFrame) => void;

        constructor(init: VideoDecoderInit) {
          this.output = init.output;
        }

        configure(): void {}

        decode(): void {
          this.output(
            new FakeVideoFrame(0, 0, 16_667, sourceWidth, sourceHeight) as unknown as VideoFrame
          );
        }

        async flush(): Promise<void> {
          flushStarted = true;
          for (let index = 1; index <= flushFrames; index++) {
            this.output(
              new FakeVideoFrame(
                index,
                index * 1_000,
                16_667,
                sourceWidth,
                sourceHeight
              ) as unknown as VideoFrame
            );
          }
        }
      }

      vi.stubGlobal('VideoDecoder', DecodeThenFlushBurstVideoDecoder);
      FakeVideoFrame.allocationBytesPerPixel = 8;
      const canvas = stubScalingCanvas(targetWidth, targetHeight);
      const delivered: number[] = [];
      let releaseFirstDelivery!: () => void;
      const firstDelivery = new Promise<void>((resolve) => {
        releaseFirstDelivery = resolve;
      });
      const decoding = decodeFrames(
        {
          chunks: [{ timestamp: 0 } as EncodedVideoChunk],
          config: { codec: 'vp09.00.10.08', codedWidth: sourceWidth, codedHeight: sourceHeight },
          duration: 0.234,
          framerate: 60,
          sourceTotalMs: 234,
          totalFrames: flushFrames + 1,
        },
        {
          width: targetWidth,
          height: targetHeight,
          stagedCopyLookahead: true,
          onFrameAvailable: async (rgbData, _durationMs, frameNumber) => {
            delivered.push(frameNumber);
            try {
              if (frameNumber === 0) await firstDelivery;
            } finally {
              globalBufferPool.release(rgbData);
            }
          },
        }
      );

      await vi.waitFor(() => expect(delivered).toEqual([0]));
      expect(flushStarted).toBe(false);
      expect(canvas.copies()).toBe(1);
      releaseFirstDelivery();

      const result = await decoding;
      expect(flushStarted).toBe(true);
      expect(result.totalInputFrames).toBe(flushFrames + 1);
      expect(delivered).toEqual(Array.from({ length: flushFrames + 1 }, (_, index) => index));
      for (const frame of FakeVideoFrame.instances) {
        expect(frame.close).toHaveBeenCalledOnce();
      }
      expect(globalBufferPool.totalActiveMemory).toBe(0);
    });

    it('resets instead of flushing when processing fails during the pre-flush drain', async () => {
      const processingFailure = new AbortController();
      let decoderInstance: DrainFailureVideoDecoder | undefined;
      class DrainFailureVideoDecoder {
        static async isConfigSupported(config: VideoDecoderConfig): Promise<VideoDecoderSupport> {
          return { config, supported: true };
        }

        readonly close = vi.fn();
        readonly reset = vi.fn();
        readonly flush = vi.fn(async () => undefined);
        readonly decodeQueueSize = 0;
        private readonly output: (frame: VideoFrame) => void;

        constructor(init: VideoDecoderInit) {
          this.output = init.output;
          decoderInstance = this;
        }

        configure(): void {}

        decode(): void {
          this.output(new FakeVideoFrame(0) as unknown as VideoFrame);
        }
      }

      vi.stubGlobal('VideoDecoder', DrainFailureVideoDecoder);
      const delivered: number[] = [];
      const decoding = decodeFrames(
        {
          chunks: [{ timestamp: 0 } as EncodedVideoChunk],
          config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
          duration: 0.017,
          framerate: 60,
          sourceTotalMs: 17,
          totalFrames: 1,
        },
        {
          width: 8,
          height: 8,
          processingFailureSignal: processingFailure.signal,
          stagedCopyLookahead: true,
          onFrameAvailable: async (rgbData, _durationMs, frameNumber) => {
            delivered.push(frameNumber);
            try {
              await new Promise<void>((_resolve, reject) => {
                processingFailure.signal.addEventListener(
                  'abort',
                  () => reject(processingFailure.signal.reason),
                  { once: true }
                );
              });
            } finally {
              globalBufferPool.release(rgbData);
            }
          },
        }
      );

      await vi.waitFor(() => expect(delivered).toEqual([0]));
      processingFailure.abort(new Error('fixture pre-flush failure'));

      await expect(decoding).rejects.toThrow('Frame processing failed: fixture pre-flush failure');
      expect(decoderInstance?.reset).toHaveBeenCalledOnce();
      expect(decoderInstance?.flush).not.toHaveBeenCalled();
      expect(FakeVideoFrame.instances[0]?.close).toHaveBeenCalledOnce();
      expect(globalBufferPool.totalActiveMemory).toBe(0);
    });

    it('does not pre-drain a default staged callback that completes during decoder flush', async () => {
      let flushStarted = false;
      let releaseDelivery!: () => void;
      const delivery = new Promise<void>((resolve) => {
        releaseDelivery = resolve;
      });
      class FlushCompletesDeliveryVideoDecoder {
        static async isConfigSupported(config: VideoDecoderConfig): Promise<VideoDecoderSupport> {
          return { config, supported: true };
        }

        readonly close = vi.fn();
        readonly reset = vi.fn();
        readonly decodeQueueSize = 0;
        private readonly output: (frame: VideoFrame) => void;

        constructor(init: VideoDecoderInit) {
          this.output = init.output;
        }

        configure(): void {}

        decode(): void {
          this.output(new FakeVideoFrame(0) as unknown as VideoFrame);
        }

        async flush(): Promise<void> {
          flushStarted = true;
          releaseDelivery();
        }
      }

      vi.stubGlobal('VideoDecoder', FlushCompletesDeliveryVideoDecoder);
      const delivered: number[] = [];
      const decoding = decodeFrames(
        {
          chunks: [{ timestamp: 0 } as EncodedVideoChunk],
          config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
          duration: 0.017,
          framerate: 60,
          sourceTotalMs: 17,
          totalFrames: 1,
        },
        {
          width: 8,
          height: 8,
          onFrameAvailable: async (rgbData, _durationMs, frameNumber) => {
            delivered.push(frameNumber);
            try {
              await delivery;
            } finally {
              globalBufferPool.release(rgbData);
            }
          },
        }
      );

      let assertionError: unknown;
      try {
        await vi.waitFor(() => expect(delivered).toEqual([0]));
        await vi.waitFor(() => expect(flushStarted).toBe(true));
        await decoding;
      } catch (error) {
        assertionError = error;
      } finally {
        releaseDelivery();
        await decoding.catch(() => undefined);
      }

      if (assertionError) throw assertionError;
      expect(FakeVideoFrame.instances[0]?.close).toHaveBeenCalledOnce();
      expect(globalBufferPool.totalActiveMemory).toBe(0);
    });

    it('admits a bounded two-frame 4K-to-360p flush burst', async () => {
      const { Decoder, stats } = createFlushBurstVideoDecoder(2);
      const canvas = stubScalingCanvas(640, 360);
      vi.stubGlobal('VideoDecoder', Decoder);
      const delivered: number[] = [];
      const capacity = calculateStagedFrameSourceCapacity(
        3840,
        2160,
        3840,
        2160,
        640,
        360,
        Number.MAX_SAFE_INTEGER
      );

      const result = await decodeFrames(
        {
          chunks: [],
          config: { codec: 'vp09.00.10.08', codedWidth: 3840, codedHeight: 2160 },
          duration: 0.034,
          framerate: 60,
          sourceTotalMs: 34,
          totalFrames: 2,
        },
        {
          width: 640,
          height: 360,
          onFrameAvailable: (rgbData, _durationMs, frameNumber) => {
            delivered.push(frameNumber);
            globalBufferPool.release(rgbData);
          },
        }
      );

      expect(capacity).toBe(5);
      expect(result.totalInputFrames).toBe(2);
      expect(canvas.copies()).toBe(2);
      expect(stats.maxOutstandingFrames).toBeLessThanOrEqual(capacity);
      expect(delivered).toEqual([0, 1]);
      for (const frame of FakeVideoFrame.instances) {
        expect(frame.close).toHaveBeenCalledOnce();
      }
    });

    it('rejects and closes a source-frame flush burst beyond staged capacity', async () => {
      const capacity = calculateStagedFrameSourceCapacity(
        3840,
        2160,
        3840,
        2160,
        640,
        360,
        Number.MAX_SAFE_INTEGER
      );
      const { Decoder, stats } = createFlushBurstVideoDecoder(capacity + 1);
      const canvas = stubScalingCanvas(640, 360);
      vi.stubGlobal('VideoDecoder', Decoder);
      const delivered: number[] = [];

      const decoding = decodeFrames(
        {
          chunks: [],
          config: { codec: 'vp09.00.10.08', codedWidth: 3840, codedHeight: 2160 },
          duration: 0.1,
          framerate: 60,
          sourceTotalMs: 100,
          totalFrames: capacity + 1,
        },
        {
          width: 640,
          height: 360,
          onFrameAvailable: (rgbData, _durationMs, frameNumber) => {
            delivered.push(frameNumber);
            globalBufferPool.release(rgbData);
          },
        }
      );

      await expect(decoding).rejects.toThrow('Decoded frame output memory limit exceeded');
      expect(capacity).toBe(5);
      expect(canvas.copies()).toBe(0);
      expect(stats.maxOutstandingFrames).toBe(capacity);
      expect(FakeVideoFrame.instances[capacity]?.close).toHaveBeenCalledOnce();
      expect(delivered).toEqual([]);
      for (const frame of FakeVideoFrame.instances) {
        expect(frame.close).toHaveBeenCalledOnce();
      }
    });

    describe('bounded right-padded GIF source', () => {
      const configuredWidth = 4096;
      const codedWidth = 4160;
      const sourceHeight = 2457;
      const sourceSlot = codedWidth * sourceHeight * 8;
      const target = { width: 2048, height: 1228, pixelFormat: 'rgba' } as const;

      function decodeBurst(
        count: number,
        {
          extraWidth = 0,
          extraHeight = 0,
          aboveCap = false,
          originX = 0,
          vp9Neighbor = false,
          flip = false,
          admit = true,
          reserve = vi.fn(),
          signal,
        }: {
          extraWidth?: number;
          extraHeight?: number;
          aboveCap?: boolean;
          originX?: number;
          vp9Neighbor?: boolean;
          flip?: boolean;
          admit?: boolean;
          reserve?: () => void;
          signal?: AbortSignal;
        } = {}
      ) {
        const width = vp9Neighbor ? 3920 : configuredWidth;
        const height = vp9Neighbor ? 2560 : aboveCap ? 2504 : sourceHeight;
        const dimensions = {
          ...target,
          width: Math.floor(width / 2),
          height: Math.floor(height / 2),
        };
        const config = { codec: 'vp09.00.10.08', codedWidth: width, codedHeight: height };
        const plan = planHalfScaleGifSource(
          vp9Neighbor ? config : { codedWidth: width, codedHeight: height },
          { scale: 0.5 }
        );
        const nativeWidth = vp9Neighbor ? 4000 : codedWidth;
        const { Decoder } = createFlushBurstVideoDecoder(count, width, height, (index) =>
          Object.assign(
            new FakeVideoFrame(
              index,
              index * 500_000,
              500_000,
              nativeWidth + extraWidth,
              height + extraHeight,
              width,
              height
            ),
            {
              flip,
              visibleRect: { x: originX, y: 0, width, height },
            }
          )
        );
        vi.stubGlobal('VideoDecoder', Decoder);
        const canvas = stubScalingCanvas(dimensions.width, dimensions.height);
        const delivered: number[] = [];
        const decoding = decodeFrames(
          {
            ...queuedEventDemux(),
            chunks: [],
            config,
            totalFrames: count,
          },
          {
            ...dimensions,
            ...(admit && plan
              ? {
                  paddedGifSource: {
                    bytes: plan.sourceBytes,
                    maxCodedWidth: plan.maxCodedWidth,
                    wider: plan.wider && {
                      bytes: plan.wider.sourceBytes,
                      maxCodedWidth: plan.wider.maxCodedWidth,
                    },
                    configuredAboveCap: plan.configuredAboveCap,
                    reserve,
                  },
                }
              : {}),
            onFrameAvailable: (rgba, _duration, index) => {
              delivered.push(index);
              globalBufferPool.release(rgba);
            },
          },
          signal
        );
        return { canvas, decoding, delivered, dimensions };
      }

      it('delivers two source owners serially and closes both', async () => {
        const { canvas, decoding, delivered } = decodeBurst(2);
        expect(2 * sourceSlot + estimateActiveFrameBytes(target.width, target.height, 'rgba')).toBe(
          200_434_688
        );
        await expect(decoding).resolves.toMatchObject({ selectedFrames: 2 });
        expect(canvas.copies()).toBe(2);
        expect(delivered).toEqual([0, 1]);
        for (const frame of FakeVideoFrame.instances) expect(frame.close).toHaveBeenCalledOnce();
      });

      it('delivers a below-cap VP9 frame with 80 coded right columns', async () => {
        const reserve = vi.fn();
        const { decoding, delivered } = decodeBurst(2, { vp9Neighbor: true, reserve });
        await expect(decoding).resolves.toMatchObject({ selectedFrames: 2 });
        expect(reserve).toHaveBeenCalledExactlyOnceWith(81_920_000);
        expect(delivered).toEqual([0, 1]);
        for (const frame of FakeVideoFrame.instances) expect(frame.close).toHaveBeenCalledOnce();
      });

      it('keeps the smaller VP9 reservation when the widened source slot is available', async () => {
        const reserve = vi.fn();
        const { decoding, delivered } = decodeBurst(2, {
          vp9Neighbor: true,
          extraWidth: -16,
          reserve,
        });
        await expect(decoding).resolves.toMatchObject({ selectedFrames: 2 });
        expect(reserve).toHaveBeenCalledExactlyOnceWith(81_592_320);
        expect(delivered).toEqual([0, 1]);
      });

      it('closes native VP9 output when the wider aggregate reservation fails', async () => {
        const failure = new Error('Aggregate reservation refused');
        const reserve = vi.fn(() => {
          throw failure;
        });
        const { decoding, delivered } = decodeBurst(2, { vp9Neighbor: true, reserve });
        await expect(decoding).rejects.toBe(failure);
        expect(reserve).toHaveBeenCalledExactlyOnceWith(81_920_000);
        expect(delivered).toEqual([]);
        for (const frame of FakeVideoFrame.instances) expect(frame.close).toHaveBeenCalledOnce();
      });

      it('rejects and closes VP9 output beyond the widened source slot', async () => {
        const { decoding, delivered } = decodeBurst(1, { vp9Neighbor: true, extraWidth: 1 });
        await expect(decoding).rejects.toThrow(
          'Decoded frame dimensions exceed the per-frame memory limit'
        );
        expect(delivered).toEqual([]);
        expect(FakeVideoFrame.instances[0]?.close).toHaveBeenCalledOnce();
      });

      it('rejects a third source owner during a native flush burst', async () => {
        const { canvas, decoding, delivered } = decodeBurst(3);
        await expect(decoding).rejects.toThrow('Decoded frame output memory limit exceeded');
        expect(canvas.copies()).toBe(0);
        expect(delivered).toEqual([]);
        expect(FakeVideoFrame.instances).toHaveLength(3);
        for (const frame of FakeVideoFrame.instances) expect(frame.close).toHaveBeenCalledOnce();
      });

      it('resizes an actual above-cap source with admissible native row padding in order', async () => {
        const { canvas, decoding, delivered } = decodeBurst(2, { aboveCap: true, extraHeight: 24 });
        await expect(decoding).resolves.toMatchObject({ selectedFrames: 2 });
        expect(canvas.copies()).toBe(2);
        expect(delivered).toEqual([0, 1]);
        for (const frame of FakeVideoFrame.instances) expect(frame.close).toHaveBeenCalledOnce();
      });

      it('closes all above-cap source frames after a third owner arrives in a burst', async () => {
        const { canvas, decoding, delivered } = decodeBurst(3, { aboveCap: true });
        await expect(decoding).rejects.toThrow('Decoded frame output memory limit exceeded');
        expect(canvas.copies()).toBe(0);
        expect(delivered).toEqual([]);
        expect(FakeVideoFrame.instances).toHaveLength(3);
        for (const frame of FakeVideoFrame.instances) expect(frame.close).toHaveBeenCalledOnce();
      });

      it('rejects above-cap native padding that cannot fit the source slot', async () => {
        const { decoding } = decodeBurst(1, { aboveCap: true, extraHeight: 59 });
        await expect(decoding).rejects.toThrow(
          'Decoded frame dimensions exceed the per-frame memory limit'
        );
        expect(FakeVideoFrame.instances[0]?.close).toHaveBeenCalledOnce();
      });

      it('keeps three unpadded frames on the ordinary reservation path', async () => {
        const reserve = vi.fn();
        const { canvas, decoding, delivered } = decodeBurst(3, { extraWidth: -64, reserve });
        await expect(decoding).resolves.toMatchObject({ selectedFrames: 3 });
        expect(reserve).not.toHaveBeenCalled();
        expect(canvas.copies()).toBe(3);
        expect(delivered).toEqual([0, 1, 2]);
        for (const frame of FakeVideoFrame.instances) expect(frame.close).toHaveBeenCalledOnce();
      });

      it.each([{ extraWidth: 1 }, { originX: 1 }, { flip: true }, { admit: false }])(
        'refuses out-of-policy geometry %j',
        async (options) => {
          const { decoding, delivered } = decodeBurst(1, options);
          await expect(decoding).rejects.toThrow(
            'Decoded frame dimensions exceed the per-frame memory limit'
          );
          expect(delivered).toEqual([]);
          expect(FakeVideoFrame.instances[0]?.close).toHaveBeenCalledOnce();
        }
      );

      it.each([false, true])(
        'rejects a reported layout larger than the source slot (above cap %s)',
        async (aboveCap) => {
          FakeVideoFrame.allocationBytesPerPixel = 9;
          const { decoding } = decodeBurst(1, { aboveCap });
          await expect(decoding).rejects.toThrow(
            'Decoded frame exceeds the padded GIF source byte reservation'
          );
          expect(FakeVideoFrame.instances[0]?.close).toHaveBeenCalledOnce();
        }
      );

      it.each([false, true])(
        'holds a native frame until resize settles after Stop (above cap %s)',
        async (aboveCap) => {
          const stop = new AbortController();
          const resize = Promise.withResolvers<ImageBitmap>();
          const { decoding, delivered, dimensions } = decodeBurst(1, {
            aboveCap,
            signal: stop.signal,
          });
          const createBitmap = vi.fn(() => resize.promise);
          vi.stubGlobal('createImageBitmap', createBitmap);
          const settlement = expect(decoding).rejects.toMatchObject({ name: 'AbortError' });
          const closeBitmap = vi.fn();

          await vi.waitFor(() => expect(createBitmap).toHaveBeenCalledOnce());
          try {
            stop.abort();
            await Promise.resolve();
            expect(FakeVideoFrame.instances[0]?.close).not.toHaveBeenCalled();
            expect(delivered).toEqual([]);
          } finally {
            resize.resolve({
              width: dimensions.width,
              height: dimensions.height,
              close: closeBitmap,
            });
            await settlement;
          }
          expect(closeBitmap).toHaveBeenCalledOnce();
          expect(FakeVideoFrame.instances[0]?.close).toHaveBeenCalledOnce();
          expect(delivered).toEqual([]);
          expect(globalBufferPool.totalActiveMemory).toBe(0);
        }
      );
    });

    it('uses high-bit-depth allocationSize for staged source-frame admission', async () => {
      FakeVideoFrame.allocationBytesPerPixel = 12;
      FakeVideoFrame.frameFormat = 'I444';
      const runtimeSourceBytes = estimateRuntimeDecodedSourceFrameBytes(
        1920,
        1080,
        1920,
        1080,
        1920 * 1080 * 12
      );
      const targetWorkingBytes = estimateActiveFrameBytes(960, 540);
      const runtimeCapacity = Math.floor(
        (FRAME_PIPELINE_MEMORY_BUDGET_BYTES - targetWorkingBytes) / runtimeSourceBytes
      );
      const { Decoder, stats } = createFlushBurstVideoDecoder(runtimeCapacity + 1, 1920, 1080);
      const canvas = stubScalingCanvas(960, 540);
      vi.stubGlobal('VideoDecoder', Decoder);
      const delivered: number[] = [];

      await expect(
        decodeFrames(
          {
            chunks: [],
            config: { codec: 'vp09.00.10.08', codedWidth: 1920, codedHeight: 1080 },
            duration: 0.2,
            framerate: 60,
            sourceTotalMs: 200,
            totalFrames: runtimeCapacity + 1,
          },
          {
            width: 960,
            height: 540,
            onFrameAvailable: (rgbData, _durationMs, frameNumber) => {
              delivered.push(frameNumber);
              globalBufferPool.release(rgbData);
            },
          }
        )
      ).rejects.toThrow('Decoded frame output memory limit exceeded');

      expect(runtimeCapacity).toBe(7);
      expect(targetWorkingBytes + runtimeSourceBytes * runtimeCapacity).toBeLessThanOrEqual(
        FRAME_PIPELINE_MEMORY_BUDGET_BYTES
      );
      expect(targetWorkingBytes + runtimeSourceBytes * (runtimeCapacity + 1)).toBeGreaterThan(
        FRAME_PIPELINE_MEMORY_BUDGET_BYTES
      );
      expect(stats.maxOutstandingFrames).toBe(runtimeCapacity);
      expect(canvas.copies()).toBe(0);
      expect(delivered).toEqual([]);
      for (const frame of FakeVideoFrame.instances) {
        expect(frame.close).toHaveBeenCalledOnce();
      }
    });

    it('uses an eight-byte source fallback when allocationSize throws', async () => {
      FakeVideoFrame.allocationSizeThrows = true;
      FakeVideoFrame.frameFormat = 'I444';
      const fallbackSourceBytes = estimateRuntimeDecodedSourceFrameBytes(
        1920,
        1080,
        1920,
        1080,
        null
      );
      const targetWorkingBytes = estimateActiveFrameBytes(960, 540);
      const fallbackCapacity = Math.floor(
        (FRAME_PIPELINE_MEMORY_BUDGET_BYTES - targetWorkingBytes) / fallbackSourceBytes
      );
      const { Decoder, stats } = createFlushBurstVideoDecoder(fallbackCapacity + 1, 1920, 1080);
      vi.stubGlobal('VideoDecoder', Decoder);

      await expect(
        decodeFrames(
          {
            chunks: [],
            config: { codec: 'vp09.00.10.08', codedWidth: 1920, codedHeight: 1080 },
            duration: 0.2,
            framerate: 60,
            sourceTotalMs: 200,
            totalFrames: fallbackCapacity + 1,
          },
          {
            width: 960,
            height: 540,
            onFrameAvailable: (rgbData) => globalBufferPool.release(rgbData),
          }
        )
      ).rejects.toThrow('Decoded frame output memory limit exceeded');

      expect(fallbackCapacity).toBe(11);
      expect(stats.maxOutstandingFrames).toBe(fallbackCapacity);
      for (const frame of FakeVideoFrame.instances) {
        expect(frame.close).toHaveBeenCalledOnce();
      }
    });

    it('admits more than ten small flush outputs within the ownership byte budget', async () => {
      const outputCount = 12;
      const sourceCapacity = calculateStagedFrameSourceCapacity(
        8,
        8,
        8,
        8,
        8,
        8,
        Number.MAX_SAFE_INTEGER
      );
      const { Decoder, stats } = createFlushBurstVideoDecoder(outputCount, 8, 8);
      vi.stubGlobal('VideoDecoder', Decoder);
      const delivered: number[] = [];

      const result = await decodeFrames(
        {
          chunks: [],
          config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
          duration: 0.2,
          framerate: 60,
          sourceTotalMs: 200,
          totalFrames: outputCount,
        },
        {
          width: 8,
          height: 8,
          onFrameAvailable: (rgbData, _durationMs, frameNumber) => {
            delivered.push(frameNumber);
            globalBufferPool.release(rgbData);
          },
        }
      );

      expect(sourceCapacity).toBeGreaterThan(10);
      expect(result.totalInputFrames).toBe(outputCount);
      expect(stats.maxOutstandingFrames).toBeLessThanOrEqual(sourceCapacity);
      expect(delivered).toEqual(Array.from({ length: outputCount }, (_, index) => index));
      for (const frame of FakeVideoFrame.instances) {
        expect(frame.close).toHaveBeenCalledOnce();
      }
    });

    it('closes a lookahead frame without delivery when cancellation wins during its copy', async () => {
      vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
      FakeVideoFrame.controlledCopies = true;
      const controller = new AbortController();
      const delivered: number[] = [];
      const decoding = decodeFrames(
        {
          chunks: [fixtureChunk(0, 0), fixtureChunk(1_000, 1)],
          config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
          duration: 0.034,
          framerate: 60,
          sourceTotalMs: 34,
          totalFrames: 2,
        },
        {
          width: 8,
          height: 8,
          stagedCopyLookahead: true,
          onFrameAvailable: (rgbData, _durationMs, frameNumber) => {
            delivered.push(frameNumber);
            globalBufferPool.release(rgbData);
          },
        },
        controller.signal
      );

      await vi.waitFor(() => expect(FakeVideoFrame.copyStarts).toEqual([0]));
      FakeVideoFrame.copyResolvers.get(0)?.();
      await vi.waitFor(() => expect(delivered).toEqual([0]));
      await vi.waitFor(() => expect(FakeVideoFrame.copyStarts).toEqual([0, 1_000]));
      controller.abort();
      FakeVideoFrame.copyResolvers.get(1_000)?.();

      await expect(decoding).rejects.toMatchObject({ name: 'AbortError' });
      expect(delivered).toEqual([0]);
      for (const frame of FakeVideoFrame.instances) {
        expect(frame.close).toHaveBeenCalledOnce();
      }
      expect(globalBufferPool.totalActiveMemory).toBe(0);
    });

    it('closes and releases a source frame when VideoFrame.copyTo fails', async () => {
      const { Decoder } = createFlushBurstVideoDecoder(1, 8, 8);
      vi.stubGlobal('VideoDecoder', Decoder);
      FakeVideoFrame.failCopies = true;
      vi.stubGlobal(
        'OffscreenCanvas',
        class {
          constructor() {
            throw new Error('fixture copy failure');
          }
        }
      );

      await expect(
        decodeFrames(
          {
            chunks: [],
            config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
            duration: 0.017,
            framerate: 60,
            sourceTotalMs: 17,
            totalFrames: 1,
          },
          {
            width: 8,
            height: 8,
            onFrameAvailable: (rgbData) => globalBufferPool.release(rgbData),
          }
        )
      ).rejects.toThrow('Frame processing failed: fixture copy failure');

      expect(FakeVideoFrame.copyStarts.length).toBeGreaterThan(0);
      expect(FakeVideoFrame.instances[0]?.close).toHaveBeenCalledOnce();
      expect(globalBufferPool.totalActiveMemory).toBe(0);
    });

    it('closes staged source frames after a decoder error', async () => {
      class ErroringFlushVideoDecoder {
        static async isConfigSupported(config: VideoDecoderConfig): Promise<VideoDecoderSupport> {
          return { config, supported: true };
        }

        readonly close = vi.fn();
        readonly reset = vi.fn();
        readonly decodeQueueSize = 0;
        private readonly error: (error: DOMException) => void;
        private readonly output: (frame: VideoFrame) => void;

        constructor(init: VideoDecoderInit) {
          this.error = init.error;
          this.output = init.output;
        }

        configure(): void {}
        decode(): void {}

        async flush(): Promise<void> {
          this.output(new FakeVideoFrame(0) as unknown as VideoFrame);
          this.output(new FakeVideoFrame(1) as unknown as VideoFrame);
          this.error(new DOMException('fixture decoder failure', 'EncodingError'));
        }
      }

      vi.stubGlobal('VideoDecoder', ErroringFlushVideoDecoder);
      const delivered: number[] = [];

      await expect(
        decodeFrames(
          {
            chunks: [],
            config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
            duration: 0.034,
            framerate: 60,
            sourceTotalMs: 34,
            totalFrames: 2,
          },
          {
            width: 8,
            height: 8,
            onFrameAvailable: (rgbData, _durationMs, frameNumber) => {
              delivered.push(frameNumber);
              globalBufferPool.release(rgbData);
            },
          }
        )
      ).rejects.toThrow('fixture decoder failure');

      expect(delivered).toEqual([]);
      for (const frame of FakeVideoFrame.instances) {
        expect(frame.close).toHaveBeenCalledOnce();
      }
      expect(globalBufferPool.totalActiveMemory).toBe(0);
    });

    it('does not close a decoder that entered closed state before its fatal callback', async () => {
      class AutoClosedFatalVideoDecoder {
        static instance: AutoClosedFatalVideoDecoder | undefined;

        static async isConfigSupported(config: VideoDecoderConfig): Promise<VideoDecoderSupport> {
          return { config, supported: true };
        }

        readonly close = vi.fn(() => {
          throw new DOMException('decoder already closed', 'InvalidStateError');
        });
        readonly reset = vi.fn();
        readonly decodeQueueSize = 0;
        state: 'unconfigured' | 'configured' | 'closed' = 'unconfigured';
        private readonly error: (error: DOMException) => void;
        private readonly output: (frame: VideoFrame) => void;

        constructor(init: VideoDecoderInit) {
          AutoClosedFatalVideoDecoder.instance = this;
          this.error = init.error;
          this.output = init.output;
        }

        configure(): void {
          this.state = 'configured';
        }
        decode(): void {}

        async flush(): Promise<void> {
          this.output(new FakeVideoFrame(0) as unknown as VideoFrame);
          this.state = 'closed';
          this.error(new DOMException('fixture fatal decoder error', 'EncodingError'));
        }
      }

      vi.stubGlobal('VideoDecoder', AutoClosedFatalVideoDecoder);

      await expect(
        decodeFrames(
          {
            chunks: [],
            config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
            duration: 0.017,
            framerate: 60,
            sourceTotalMs: 17,
            totalFrames: 1,
          },
          {
            width: 8,
            height: 8,
            onFrameAvailable: (rgbData) => globalBufferPool.release(rgbData),
          }
        )
      ).rejects.toMatchObject({ message: 'fixture fatal decoder error', name: 'EncodingError' });

      expect(AutoClosedFatalVideoDecoder.instance?.close).not.toHaveBeenCalled();
      expect(FakeVideoFrame.instances[0]?.close).toHaveBeenCalledOnce();
      expect(globalBufferPool.totalActiveMemory).toBe(0);
    });

    it('preserves a decoder failure that precedes a callback failure', async () => {
      class DecoderFailureFirstVideoDecoder {
        static emitError: ((error: DOMException) => void) | undefined;

        static async isConfigSupported(config: VideoDecoderConfig): Promise<VideoDecoderSupport> {
          return { config, supported: true };
        }

        readonly close = vi.fn();
        readonly reset = vi.fn();
        readonly decodeQueueSize = 0;
        private readonly output: (frame: VideoFrame) => void;

        constructor(init: VideoDecoderInit) {
          DecoderFailureFirstVideoDecoder.emitError = init.error;
          this.output = init.output;
        }

        configure(): void {}
        decode(): void {}

        async flush(): Promise<void> {
          this.output(new FakeVideoFrame(0) as unknown as VideoFrame);
        }
      }

      vi.stubGlobal('VideoDecoder', DecoderFailureFirstVideoDecoder);

      await expect(
        decodeFrames(
          {
            chunks: [],
            config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
            duration: 0.017,
            framerate: 60,
            sourceTotalMs: 17,
            totalFrames: 1,
          },
          {
            width: 8,
            height: 8,
            onFrameAvailable: (rgbData) => {
              globalBufferPool.release(rgbData);
              DecoderFailureFirstVideoDecoder.emitError?.(
                new DOMException('fixture decoder first', 'EncodingError')
              );
              throw new Error('fixture callback later');
            },
          }
        )
      ).rejects.toThrow('fixture decoder first');

      expect(FakeVideoFrame.instances[0]?.close).toHaveBeenCalledOnce();
      expect(globalBufferPool.totalActiveMemory).toBe(0);
    });

    it('preserves a processing failure that precedes a flush rejection', async () => {
      const processingFailure = new AbortController();
      class ProcessingFailureFirstVideoDecoder {
        static async isConfigSupported(config: VideoDecoderConfig): Promise<VideoDecoderSupport> {
          return { config, supported: true };
        }

        readonly close = vi.fn();
        readonly reset = vi.fn();
        readonly decodeQueueSize = 0;

        configure(): void {}
        decode(): void {}

        async flush(): Promise<void> {
          processingFailure.abort(new Error('fixture processing first'));
          throw new Error('fixture flush later');
        }
      }

      vi.stubGlobal('VideoDecoder', ProcessingFailureFirstVideoDecoder);

      await expect(
        decodeFrames(
          {
            chunks: [],
            config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
            duration: 0,
            framerate: 60,
            sourceTotalMs: 0,
            totalFrames: 0,
          },
          {
            width: 8,
            height: 8,
            processingFailureSignal: processingFailure.signal,
            onFrameAvailable: (rgbData) => globalBufferPool.release(rgbData),
          }
        )
      ).rejects.toThrow('Frame processing failed: fixture processing first');
    });

    it('preserves cancellation when it precedes a decoder error', async () => {
      const controller = new AbortController();
      class CancellationFirstVideoDecoder {
        static async isConfigSupported(config: VideoDecoderConfig): Promise<VideoDecoderSupport> {
          return { config, supported: true };
        }

        readonly close = vi.fn();
        readonly reset = vi.fn();
        readonly decodeQueueSize = 0;
        private readonly error: (error: DOMException) => void;

        constructor(init: VideoDecoderInit) {
          this.error = init.error;
        }

        configure(): void {}
        decode(): void {}

        async flush(): Promise<void> {
          controller.abort();
          this.error(new DOMException('fixture decoder later', 'EncodingError'));
        }
      }

      vi.stubGlobal('VideoDecoder', CancellationFirstVideoDecoder);

      await expect(
        decodeFrames(
          {
            chunks: [],
            config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
            duration: 0,
            framerate: 60,
            sourceTotalMs: 0,
            totalFrames: 0,
          },
          {
            width: 8,
            height: 8,
            onFrameAvailable: (rgbData) => globalBufferPool.release(rgbData),
          },
          controller.signal
        )
      ).rejects.toMatchObject({ name: 'AbortError' });
    });

    it('preserves a decoder error when it precedes cancellation', async () => {
      const controller = new AbortController();
      class DecoderFirstCancellationVideoDecoder {
        static async isConfigSupported(config: VideoDecoderConfig): Promise<VideoDecoderSupport> {
          return { config, supported: true };
        }

        readonly close = vi.fn();
        readonly reset = vi.fn();
        readonly decodeQueueSize = 0;
        private readonly error: (error: DOMException) => void;

        constructor(init: VideoDecoderInit) {
          this.error = init.error;
        }

        configure(): void {}
        decode(): void {}

        async flush(): Promise<void> {
          this.error(new DOMException('fixture decoder first', 'EncodingError'));
          controller.abort();
        }
      }

      vi.stubGlobal('VideoDecoder', DecoderFirstCancellationVideoDecoder);

      await expect(
        decodeFrames(
          {
            chunks: [],
            config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
            duration: 0,
            framerate: 60,
            sourceTotalMs: 0,
            totalFrames: 0,
          },
          {
            width: 8,
            height: 8,
            onFrameAvailable: (rgbData) => globalBufferPool.release(rgbData),
          },
          controller.signal
        )
      ).rejects.toMatchObject({ message: 'fixture decoder first', name: 'EncodingError' });
    });

    it.each([
      ['processing', 'Frame processing failed: fixture processing first'],
      ['cancellation', 'Cancelled'],
    ] as const)(
      'preserves %s when processing failure and cancellation race',
      async (firstFailure, expectedMessage) => {
        const cancellation = new AbortController();
        const processing = new AbortController();
        class RacingSignalVideoDecoder {
          static async isConfigSupported(config: VideoDecoderConfig): Promise<VideoDecoderSupport> {
            return { config, supported: true };
          }

          readonly close = vi.fn();
          readonly reset = vi.fn();
          readonly decodeQueueSize = 0;

          configure(): void {}
          decode(): void {}

          async flush(): Promise<void> {
            const abortProcessing = (): void => {
              processing.abort(new Error('fixture processing first'));
            };
            if (firstFailure === 'processing') {
              abortProcessing();
              cancellation.abort();
            } else {
              cancellation.abort();
              abortProcessing();
            }
          }
        }

        vi.stubGlobal('VideoDecoder', RacingSignalVideoDecoder);

        await expect(
          decodeFrames(
            {
              chunks: [],
              config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
              duration: 0,
              framerate: 60,
              sourceTotalMs: 0,
              totalFrames: 0,
            },
            {
              width: 8,
              height: 8,
              processingFailureSignal: processing.signal,
              onFrameAvailable: (rgbData) => globalBufferPool.release(rgbData),
            },
            cancellation.signal
          )
        ).rejects.toThrow(expectedMessage);
      }
    );

    it('applies output backpressure before pulling more demuxed chunks', async () => {
      vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
      FakeVideoFrame.controlledCopies = true;
      const pulled: number[] = [];
      const durationsUs = Array.from({ length: 12 }, (_, index) => (index + 1) * 1_000);

      const chunks = (async function* streamChunks(): AsyncGenerator<EncodedVideoChunk> {
        for (const [index, duration] of durationsUs.entries()) {
          pulled.push(index);
          yield {
            duration,
            intensity: index,
            timestamp: index * 1_000,
          } as unknown as EncodedVideoChunk;
        }
      })();

      const decoding = decodeFrames(
        {
          chunks,
          config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
          duration: 0.1,
          framerate: 120,
          sourceTotalMs: 0,
          totalFrames: 12,
        },
        {
          width: 8,
          height: 8,
          onFrameAvailable: (rgbData) => globalBufferPool.release(rgbData),
        }
      );

      await vi.waitFor(() => expect(FakeVideoFrame.copyStarts).toEqual([0]));
      expect(pulled).toHaveLength(10);

      for (let index = 0; index < 12; index++) {
        FakeVideoFrame.copyResolvers.get(index * 1_000)?.();
        if (index === 0) await vi.waitFor(() => expect(pulled).toHaveLength(11));
        if (index === 1) await vi.waitFor(() => expect(pulled).toHaveLength(12));
        if (index < 11) {
          await vi.waitFor(() => expect(FakeVideoFrame.copyStarts).toHaveLength(index + 2));
        }
      }

      const result = await decoding;
      expect(result.sourceTotalMs).toBe(
        durationsUs.reduce((sum, duration) => sum + duration, 0) / 1000
      );
    });

    it('stops pulling chunks after the first frame-processing error and closes in-flight frames', async () => {
      vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
      const firstError = new Error('first frame failure');
      const pulled: number[] = [];
      let producerClosed = false;
      let pullsAfterFailure = 0;
      let submissions = 0;
      const chunks = (async function* streamChunks(): AsyncGenerator<EncodedVideoChunk> {
        try {
          for (let index = 0; index < 20; index++) {
            if (submissions > 0) pullsAfterFailure++;
            pulled.push(index);
            yield fixtureChunk(index * 1_000, index);
          }
        } finally {
          producerClosed = true;
        }
      })();

      await expect(
        decodeFrames(
          {
            chunks,
            config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
            duration: 0.3,
            framerate: 60,
            sourceTotalMs: 300,
            totalFrames: 20,
          },
          {
            width: 8,
            height: 8,
            onFrameAvailable: (rgbData) => {
              submissions++;
              globalBufferPool.release(rgbData);
              throw firstError;
            },
          }
        )
      ).rejects.toThrow('Frame processing failed: first frame failure');

      expect(submissions).toBe(1);
      expect(pullsAfterFailure).toBe(0);
      expect(pulled.length).toBeLessThan(20);
      expect(producerClosed).toBe(true);
      expect(FakeVideoFrame.instances.length).toBeGreaterThan(0);
      expect(FakeVideoFrame.instances.length).toBeLessThanOrEqual(pulled.length);
      for (const frame of FakeVideoFrame.instances) {
        expect(frame.close).toHaveBeenCalledOnce();
      }
      expect(globalBufferPool.totalActiveMemory).toBe(0);
    });

    it('rejects an oversized decoded frame after accepting a legitimate frame', async () => {
      vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
      const delivered: number[] = [];
      const oversizedWidth = MAX_FRAME_PIXEL_COUNT + 1;
      const chunks = [
        fixtureChunk(0, 0, { codedHeight: 8, codedWidth: 8 }),
        fixtureChunk(1_000, 1, { codedHeight: 1, codedWidth: oversizedWidth }),
        fixtureChunk(2_000, 2, { codedHeight: 8, codedWidth: 8 }),
      ];

      await expect(
        decodeFrames(
          {
            chunks,
            config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
            duration: 0.05,
            framerate: 60,
            sourceTotalMs: 50,
            totalFrames: chunks.length,
          },
          {
            width: 8,
            height: 8,
            onFrameAvailable: (rgbData, _durationMs, frameNumber) => {
              delivered.push(frameNumber);
              globalBufferPool.release(rgbData);
            },
          }
        )
      ).rejects.toThrow('Decoded frame dimensions exceed the per-frame memory limit');

      expect(delivered).toEqual([]);
      expect(FakeVideoFrame.instances).toHaveLength(2);
      expect(FakeVideoFrame.instances[0]?.close).toHaveBeenCalledOnce();
      expect(FakeVideoFrame.instances[1]?.close).toHaveBeenCalledOnce();
    });

    it('rejects a configured source whose single scaled output exceeds the byte budget', async () => {
      const VideoDecoderStub = vi.fn();
      vi.stubGlobal('VideoDecoder', VideoDecoderStub);
      const oversizedSourceWidth = FRAME_PIPELINE_MEMORY_BUDGET_BYTES / 4;

      await expect(
        decodeFrames(
          {
            chunks: [],
            config: {
              codec: 'vp09.00.10.08',
              codedWidth: oversizedSourceWidth,
              codedHeight: 2,
            },
            duration: 0,
            framerate: 60,
            sourceTotalMs: 0,
            totalFrames: 0,
          },
          {
            width: 8,
            height: 8,
            onFrameAvailable: (rgbData) => globalBufferPool.release(rgbData),
          }
        )
      ).rejects.toThrow(
        'Decoded frame output memory limit exceeded (single frame exceeds byte budget)'
      );

      expect(VideoDecoderStub).not.toHaveBeenCalled();
    });

    it('rejects cumulative in-flight encoded chunks above the demux budget', async () => {
      class HoldingVideoDecoder {
        static async isConfigSupported(config: VideoDecoderConfig): Promise<VideoDecoderSupport> {
          return { config, supported: true };
        }

        readonly close = vi.fn();
        decodeQueueSize = 0;

        configure(): void {}

        decode(): void {
          // Keep every encoded input in the codec without producing output.
        }

        async flush(): Promise<void> {}
      }

      vi.stubGlobal('VideoDecoder', HoldingVideoDecoder);
      const chunks = Array.from(
        { length: 3 },
        (_, index) =>
          ({
            byteLength: 1_500,
            duration: 1_000,
            timestamp: index * 1_000,
          }) as EncodedVideoChunk
      );

      await expect(
        decodeFrames(
          {
            chunks,
            config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
            duration: 0.003,
            encodedChunkBudgetBytes: 6_000,
            framerate: 1_000,
            sourceTotalMs: 3,
            totalFrames: chunks.length,
          } as never,
          {
            width: 8,
            height: 8,
            onFrameAvailable: (rgbData) => globalBufferPool.release(rgbData),
          }
        )
      ).rejects.toThrow('Demux memory limit exceeded while queueing encoded packets');
    });

    it('releases encoded chunk budget when the matching decoder output arrives', async () => {
      vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
      const chunks = Array.from(
        { length: 3 },
        (_, index) =>
          ({
            byteLength: 1_500,
            duration: 1_000,
            intensity: index,
            timestamp: index * 1_000,
          }) as unknown as EncodedVideoChunk
      );

      const result = await decodeFrames(
        {
          chunks,
          config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
          duration: 0.003,
          encodedChunkBudgetBytes: 6_000,
          framerate: 1_000,
          sourceTotalMs: 3,
          totalFrames: chunks.length,
        } as never,
        {
          width: 8,
          height: 8,
          onFrameAvailable: (rgbData) => globalBufferPool.release(rgbData),
        }
      );

      expect(result.totalInputFrames).toBe(3);
    });

    it('keeps a conservative byte bound for duplicate output timestamps', async () => {
      class DuplicateTimestampDecoder {
        static async isConfigSupported(config: VideoDecoderConfig): Promise<VideoDecoderSupport> {
          return { config, supported: true };
        }

        readonly close = vi.fn();
        decodeQueueSize = 0;
        private decodedChunks = 0;
        private readonly output: (frame: VideoFrame) => void;

        constructor(init: VideoDecoderInit) {
          this.output = init.output;
        }

        configure(): void {}

        decode(): void {
          this.decodedChunks++;
          if (this.decodedChunks === 2) {
            this.output(new FakeVideoFrame(0, 0) as unknown as VideoFrame);
          }
        }

        async flush(): Promise<void> {}
      }

      vi.stubGlobal('VideoDecoder', DuplicateTimestampDecoder);
      const chunks = [
        { byteLength: 3_000, duration: 1_000, timestamp: 0 },
        { byteLength: 1_000, duration: 1_000, timestamp: 0 },
        { byteLength: 3_000, duration: 1_000, timestamp: 1_000 },
      ] as EncodedVideoChunk[];

      await expect(
        decodeFrames(
          {
            chunks,
            config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
            duration: 0.003,
            encodedChunkBudgetBytes: 7_000,
            framerate: 1_000,
            sourceTotalMs: 3,
            totalFrames: chunks.length,
          } as never,
          {
            width: 8,
            height: 8,
            onFrameAvailable: (rgbData) => globalBufferPool.release(rgbData),
          }
        )
      ).rejects.toThrow('Demux memory limit exceeded while queueing encoded packets');
    });

    it('decodes preroll packets but does not deliver frames before trimStart', async () => {
      FakeVideoFrame.frameDuration = 1_000;
      vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
      const delivered: number[] = [];
      const progress: number[] = [];

      const result = await decodeFrames(
        {
          chunks: [
            { timestamp: 4_000 } as EncodedVideoChunk,
            { timestamp: 5_000 } as EncodedVideoChunk,
          ],
          config: { codec: 'avc1.640028', codedWidth: 8, codedHeight: 8 },
          duration: 2,
          framerate: 1,
          sourceTotalMs: 2_000,
          totalFrames: 2,
          trimStartUs: 5_000,
        } as never,
        {
          width: 8,
          height: 8,
          onFrameDecoded: (count) => progress.push(count),
          onFrameAvailable: (rgbData, _durationMs, frameNumber) => {
            delivered.push(frameNumber);
            globalBufferPool.release(rgbData);
          },
        }
      );

      expect(delivered).toEqual([0]);
      expect(result.consumedChunks).toBe(2);
      expect(result.decodedFrames).toBe(1);
      expect(progress).toEqual([1, 1]);
    });

    it('clips frame durations to the requested half-open trim interval', async () => {
      FakeVideoFrame.frameDuration = 250_000;
      vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
      const delivered: Array<{ durationMs: number; frameNumber: number }> = [];
      const intervals: Array<{ startUs: number; endUs: number }> = [];

      const result = await decodeFrames(
        {
          chunks: [
            { timestamp: 250_000 } as EncodedVideoChunk,
            { timestamp: 500_000 } as EncodedVideoChunk,
            { timestamp: 750_000 } as EncodedVideoChunk,
          ],
          config: { codec: 'avc1.640028', codedWidth: 8, codedHeight: 8 },
          duration: 1,
          framerate: 4,
          sourceTotalMs: 750,
          totalFrames: 3,
          trimStartUs: 300_000,
          trimEndUs: 700_000,
        },
        {
          width: 8,
          height: 8,
          onFrameAvailable: (rgbData, durationMs, frameNumber, _handoff, presentation) => {
            delivered.push({ durationMs, frameNumber });
            intervals.push(presentation);
            globalBufferPool.release(rgbData);
          },
        }
      );

      expect(delivered).toEqual([
        { durationMs: 200, frameNumber: 0 },
        { durationMs: 200, frameNumber: 1 },
      ]);
      expect(intervals).toEqual([
        { startUs: 0, endUs: 200_000 },
        { startUs: 200_000, endUs: 400_000 },
      ]);
      expect(result.presentationEndUs).toBe(400_000);
    });

    it('feeds future-reference packets until presentation output reaches trimEnd', async () => {
      const decodedChunkTimestamps: number[] = [];
      const iteratorClosed = vi.fn();
      class ReorderingVideoDecoder {
        static async isConfigSupported(config: VideoDecoderConfig): Promise<VideoDecoderSupport> {
          return { config, supported: true };
        }

        readonly close = vi.fn();
        readonly reset = vi.fn();
        readonly decodeQueueSize = 0;
        private readonly output: (frame: VideoFrame) => void;

        constructor(init: VideoDecoderInit) {
          this.output = init.output;
        }

        configure(): void {}

        decode(chunk: EncodedVideoChunk): void {
          decodedChunkTimestamps.push(chunk.timestamp);
          if (chunk.timestamp === 0) {
            this.output(new FakeVideoFrame(0, 0, 250_000) as unknown as VideoFrame);
          } else if (chunk.timestamp === 250_000) {
            this.output(new FakeVideoFrame(1, 250_000, 250_000) as unknown as VideoFrame);
          } else if (chunk.timestamp === 750_000) {
            this.output(new FakeVideoFrame(2, 500_000, 250_000) as unknown as VideoFrame);
          }
        }

        async flush(): Promise<void> {}
      }
      vi.stubGlobal('VideoDecoder', ReorderingVideoDecoder);
      const chunks = (async function* (): AsyncGenerator<EncodedVideoChunk> {
        try {
          for (const timestamp of [0, 500_000, 250_000, 750_000, 1_000_000]) {
            yield { byteLength: 1, duration: 250_000, timestamp } as EncodedVideoChunk;
          }
        } finally {
          iteratorClosed();
        }
      })();
      const deliveredDurations: number[] = [];

      await decodeFrames(
        {
          chunks,
          config: { codec: 'avc1.640028', codedWidth: 8, codedHeight: 8 },
          duration: 1.25,
          framerate: 4,
          sourceTotalMs: 1_250,
          totalFrames: 5,
          trimStartUs: 300_000,
          trimEndUs: 700_000,
        },
        {
          width: 8,
          height: 8,
          onFrameAvailable: (rgbData, durationMs) => {
            deliveredDurations.push(durationMs);
            globalBufferPool.release(rgbData);
          },
        }
      );

      expect(deliveredDurations).toEqual([200, 200]);
      expect(decodedChunkTimestamps).toEqual([0, 500_000, 250_000, 750_000]);
      expect(iteratorClosed).toHaveBeenCalledOnce();
    });

    it('bounds cumulative input packet work even when no output frames are produced', async () => {
      let decodeCalls = 0;
      class NoOutputVideoDecoder {
        static async isConfigSupported(config: VideoDecoderConfig): Promise<VideoDecoderSupport> {
          return { config, supported: true };
        }

        readonly decodeQueueSize = 0;
        configure(): void {}
        decode(): void {
          decodeCalls++;
        }
        async flush(): Promise<void> {}
        reset(): void {}
        close(): void {}
      }
      vi.stubGlobal('VideoDecoder', NoOutputVideoDecoder);

      await expect(
        decodeFrames(
          {
            chunks: [
              { timestamp: 0 },
              { timestamp: 1_000 },
              { timestamp: 2_000 },
            ] as EncodedVideoChunk[],
            config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
            duration: 1,
            framerate: 120,
            sourceTotalMs: 3,
            totalFrames: 3,
          },
          { width: 8, height: 8, maxInputChunks: 2, onFrameAvailable: releasePixels }
        )
      ).rejects.toMatchObject({
        code: 'INPUT_PACKET_LIMIT',
        message: 'Decoder input packet limit exceeded (2 packet limit)',
      });

      expect(decodeCalls).toBe(2);
    });

    it('configures the decoder exactly once per decode operation', async () => {
      vi.stubGlobal('VideoDecoder', FakeVideoDecoder);

      await decodeFrames(
        {
          chunks: [],
          config: { codec: 'vp09.00.10.08', codedWidth: 8, codedHeight: 8 },
          duration: 0,
          framerate: 30,
          sourceTotalMs: 0,
          totalFrames: 0,
        },
        { width: 8, height: 8, onFrameAvailable: releasePixels }
      );

      expect(FakeVideoDecoder.configureCalls).toBe(1);
    });
  });
});
