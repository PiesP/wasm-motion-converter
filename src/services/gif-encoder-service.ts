// SPDX-License-Identifier: MIT
// Copyright (c) 2025-2026 PiesP

/**
 * GIF Encoder Service — Streaming Architecture
 *
 * The retained path accepts a direct read into its RGBA arena or stages
 * host pixels. It protects up to two indexed frames while resolving display
 * holds. When that layout cannot fit, the admitted JS-index route is used.
 */

import { schedulerYield as yieldToMain } from '@piesp/browser-core/util';
import {
  BYTES_PER_MB,
  GIF_LZW_RATIO,
  GIF_MAX_BUFFER_BYTES,
  GIF_MAX_FRAME_DELAY_CS,
  GIF_MIN_FRAME_DELAY_MS,
} from '@utils/constants';
import { estimateManualFrames } from '@utils/frame-rate';
import { logger } from '@utils/logger';

import { globalBufferPool } from './buffer-pool';
import { ConversionMemoryLimitError } from './conversion-memory-limit-error';
import { decodeFrames, type BorrowedGifFrame, type PresentationInterval } from './decoder-service';
import type { DemuxResult } from './demuxer-service';
import { createDynamicDecimationController } from './dynamic-decimation-controller';
import type { BaseEncoderOptions } from './encoder-common';
import { planHalfScaleGifSource } from './frame-utils';
import { OwnedGifWriter } from './gif-owned-writer';
import {
  compactIndexedPalette,
  gifColorDepth,
  remapToGifGlobalPalette,
  sameExpandedGifPixels,
} from './gif-palette-utils';
import {
  compileGifScalarModule,
  createGifScalarQuantizer,
  type GifScalarQuantizer,
} from './gif-scalar-wasm';
import { GifWorkerPool, type GifEncodedWorkerResult } from './gif-worker-pool';
import {
  OutputLimitError,
  projectsOverOutputBudget,
  resolveOutputLimits,
  selectedDurationMs,
} from './output-limits';

const QUALITY_COLORS: Record<BaseEncoderOptions['quality'], number> = {
  low: 64, // 128 → 64: perceptual studies show banding is visible below ~32 colors,
  // but 64 colors provides acceptable quality for "low" preset while
  // reducing palette computation time and file size
  medium: 128,
  high: 256,
};

// Bayer ordered dithering strength per quality (0-255 range, lower = subtler)
// low quality: dithering disabled (0) — fewer colors don't benefit from dithering
const QUALITY_DITHER_STRENGTH: Record<BaseEncoderOptions['quality'], number> = {
  low: 0,
  medium: 8,
  high: 12, // 4 → 12: high quality needs stronger dithering to produce
  // smooth gradients with full 256-color palette; 4 was too subtle
};

/** Conservative allowance for the bounded 256-color remap and hash tables. */
const GIF_PALETTE_COMPARISON_BYTES = 32 * 1024;
/** Ordered number[][] conversion and retained GIF palettes (at most 256 colors). */
const GIF_SCALAR_PALETTE_BYTES = 32 * 1024;

export interface GifChunkSink {
  append(
    chunk: Blob,
    offset: number,
    signal?: AbortSignal,
    precomputedBytes?: Uint8Array
  ): Promise<void>;
  publish(totalBytes: number, signal?: AbortSignal): Promise<void>;
}

interface GifEncoderOptions extends BaseEncoderOptions {
  /** Assert the aggregate Worker budget using the GIF stream's live peak bytes. */
  assertAdditionalMemoryBytes?: ((additionalBytes: number) => void) | undefined;
  /** Optional precompiled GIF quantizer module whose fetch overlapped demuxing. */
  precompiledModule?: Promise<WebAssembly.Module> | undefined;
}

const GIF_MIN_FRAME_DELAY_CS = GIF_MIN_FRAME_DELAY_MS / 10;

/** Quantize absolute source time once, so frame-by-frame rounding cannot drift. */
function gifTimeCs(presentationUs: number): number {
  if (!Number.isSafeInteger(presentationUs) || presentationUs < 0) {
    throw new RangeError('GIF presentation time exceeds integer range');
  }
  return Math.round(presentationUs / 10_000);
}

/**
 * Encode demuxed video frames to GIF with streaming decode→encode.
 *
 * An indexed frame can stay pending until a later timestamp or the clip
 * endpoint fixes its hold. Encoded output has a separate budget.
 */
export function encodeGif(
  demux: DemuxResult,
  opts: GifEncoderOptions,
  signal?: AbortSignal
): Promise<Uint8Array>;
export function encodeGif(
  demux: DemuxResult,
  opts: GifEncoderOptions,
  signal: AbortSignal | undefined,
  output: 'blob'
): Promise<Blob>;
export function encodeGif(
  demux: DemuxResult,
  opts: GifEncoderOptions,
  signal: AbortSignal | undefined,
  output: 'blob' | GifChunkSink
): Promise<Blob | number>;
export async function encodeGif(
  demux: DemuxResult,
  opts: GifEncoderOptions,
  signal?: AbortSignal,
  output?: 'blob' | GifChunkSink
): Promise<Uint8Array | Blob | number> {
  const srcW = opts.width;
  const srcH = opts.height;
  const w = Math.max(1, Math.floor(srcW * opts.scale));
  const h = Math.max(1, Math.floor(srcH * opts.scale));
  const maxColors = QUALITY_COLORS[opts.quality];
  const ditherStrength = QUALITY_DITHER_STRENGTH[opts.quality];
  const frameDecimation = opts.frameDecimation ?? 1;
  const outputLimits = resolveOutputLimits('gif', opts);

  let sourcePlan = planHalfScaleGifSource({ ...demux.config, rotation: demux.rotation }, opts);
  if (sourcePlan && (sourcePlan.width !== srcW || sourcePlan.height !== srcH)) sourcePlan = null;

  logger.info('encoders', '  │  ├─ GIF: codec support check', { codec: demux.config.codec });

  const startTime = performance.now();

  const clipMs = selectedDurationMs(demux);
  // Streaming encoder — writes frames one at a time
  const estimatedFrames =
    opts.manualFps !== undefined && Number.isFinite(clipMs) && clipMs > 0
      ? estimateManualFrames(clipMs / 1000, opts.manualFps)
      : Math.max(1, Math.floor(demux.totalFrames / frameDecimation));
  const estimatedBytes = Math.min(w * h * estimatedFrames * GIF_LZW_RATIO, GIF_MAX_BUFFER_BYTES);
  let initialCapacity = 1;
  const requestedInitialCapacity = Math.max(4096, Math.round(estimatedBytes));
  while (
    initialCapacity < requestedInitialCapacity &&
    initialCapacity < outputLimits.maxOutputBytes
  ) {
    initialCapacity *= 2;
  }
  const sink = typeof output === 'object' ? output : undefined;
  // In persistent mode the writer owns at most one frame of sealed segments and its staging
  // buffer. The separately capped logical output outlives the worker.
  const maxOutputBytes = sink
    ? Math.min(16 * BYTES_PER_MB, outputLimits.maxOutputBytes)
    : outputLimits.maxOutputBytes;
  const initialStreamCapacity =
    output !== undefined
      ? Math.min(initialCapacity, 1024 * 1024, Math.max(1, Math.floor(maxOutputBytes / 8)))
      : Math.min(maxOutputBytes, initialCapacity);
  opts.assertAdditionalMemoryBytes?.(initialStreamCapacity);
  if (sourcePlan) {
    try {
      opts.assertAdditionalMemoryBytes?.(initialStreamCapacity + sourcePlan.frameBytes);
    } catch (error) {
      if (sourcePlan.configuredAboveCap || !(error instanceof ConversionMemoryLimitError))
        throw error;
      // The normal decoder route remains available without the padding reserve.
      sourcePlan = null;
    }
  }
  const pixelCount = w * h;
  const exactRgbaBytes = pixelCount * 4;
  let lastIndexedData: Uint8Array | number | null = null;
  let liveIndexedBytes = 0;
  let comparisonWorkingBytes = 0;
  let wasmCapacity = 0;
  let paddedDecodeBytes = sourcePlan?.configuredAboveCap ? sourcePlan.frameBytes : 0;

  const assertGifWorkingMemory = (
    streamPeakBytes: number,
    indexedBytes = liveIndexedBytes + comparisonWorkingBytes,
    wasmPeakBytes = wasmCapacity
  ): void => {
    const additionalBytes =
      paddedDecodeBytes +
      streamPeakBytes +
      indexedBytes +
      wasmPeakBytes +
      (wasmPeakBytes > 0 ? GIF_SCALAR_PALETTE_BYTES : 0);
    if (!Number.isSafeInteger(additionalBytes)) {
      throw new RangeError('GIF working memory estimate exceeds the safe integer range');
    }
    opts.assertAdditionalMemoryBytes?.(additionalBytes);
  };

  let quantizePalette: GifScalarQuantizer | undefined;
  const encoder = new OwnedGifWriter(
    initialStreamCapacity,
    maxOutputBytes,
    (peak) => assertGifWorkingMemory(peak),
    (indices, depth) => {
      if (!quantizePalette) {
        throw new Error('GIF coordinator quantizer is not initialized');
      }
      return quantizePalette.compress(indices, depth);
    },
    opts.playCount,
    output !== undefined
  );
  let persistedBytes = 0;
  async function persistChunk(chunk: Blob, precomputedBytes?: Uint8Array): Promise<void> {
    signal?.throwIfAborted();
    if (opts.maxOutputBytes !== undefined && persistedBytes + chunk.size > opts.maxOutputBytes)
      throw new OutputLimitError('gif', 'byte', opts.maxOutputBytes);
    await sink!.append(chunk, persistedBytes, signal, precomputedBytes);
    persistedBytes += chunk.size;
  }

  const requireQuantizer = (): GifScalarQuantizer => {
    if (!quantizePalette) {
      throw new Error('GIF coordinator quantizer is not initialized');
    }
    return quantizePalette;
  };
  const sharedModulePromise =
    opts.precompiledModule ??
    (typeof Worker !== 'undefined' && !sourcePlan && estimatedFrames >= 4
      ? compileGifScalarModule(signal)
      : undefined);
  void sharedModulePromise?.catch(() => undefined);
  // A refused prospective reservation keeps the entire conversion on the
  // existing JS-index route. A failed actual growth remains terminal.
  let parallelPool: GifWorkerPool | null = null;
  let retained = false;

  let lastPalette: number[][] | null = null;
  let globalPalette: number[][] | null = null;
  let retainedGlobalLength = 0;
  let lastColorHash = 0;
  let outputTotalDelay = 0;
  let encodeIdx = 0;
  let retainedMappedFrames = 0;
  let outputFrames = 0;
  let splitFrames = 0;
  let totalInputFrames = 0;
  /** Estimated total frames from demuxer — used for progress reporting only */
  let estimatedTotalFrames = 0;
  let skippedByDecimation = 0;
  let smartSkipped = 0;
  let sourceTotalMs = demux.sourceTotalMs;

  let pendingStartUs: number | null = null;
  let pendingStartCs: number | null = null;
  let firstPendingStartUs: number | null = null;
  let lastIndexedBytes = 0;
  type PendingFrame = {
    indexed: Uint8Array | number;
    palette: number[][] | null;
    colorHash: number;
    indexedBytes: number;
    startUs: number;
    startCs: number;
    compressed?: Uint8Array | undefined;
    depth?: number | undefined;
    useGlobalPalette?: boolean | undefined;
  };
  let deferredPredecessor: PendingFrame | null = null;
  let pendingCompressed: Uint8Array | undefined;
  let pendingDepth: number | undefined;
  let pendingUseGlobalPalette: boolean | undefined;

  // Dynamic decimation controller — monitors JS heap and skips frames under pressure
  const decimationController = createDynamicDecimationController(opts.decimationMemoryCheck);

  function assertCanWriteOutputFrame(): void {
    if (outputFrames >= outputLimits.maxFrames) {
      throw new OutputLimitError('gif', 'frame', outputLimits.maxFrames);
    }
  }

  function writeIndexedFrame(
    indexed: Uint8Array | number,
    delay: number,
    palette: number[][] | null,
    useGlobalPalette: boolean,
    precompressed?: Uint8Array,
    precompressedDepth?: number
  ): void {
    if (
      !Number.isInteger(delay) ||
      delay < GIF_MIN_FRAME_DELAY_MS ||
      delay > GIF_MAX_FRAME_DELAY_CS * 10
    ) {
      throw new RangeError('GIF frame delay violates the viewer-safe schedule');
    }
    assertCanWriteOutputFrame();
    const writeStart = opts.profileOperation ? performance.now() : null;
    if (precompressed && precompressedDepth !== undefined) {
      encoder.writeCompressedFrame(precompressed, pixelCount, w, h, {
        ...(useGlobalPalette ? {} : palette ? { palette } : {}),
        colorDepth: precompressedDepth,
        delay,
      });
      if (!globalPalette && palette) globalPalette = palette;
    } else if (retained) {
      if (typeof indexed !== 'number') throw new RangeError('Invalid retained GIF frame');
      const quantizer = requireQuantizer();
      const paletteLength = quantizer.retainedPaletteLength(indexed);
      const localPalette = useGlobalPalette ? undefined : quantizer.retainedPalette(indexed);
      const depth = gifColorDepth(useGlobalPalette ? retainedGlobalLength : paletteLength);
      const compressed = quantizer.compressRetained(indexed, depth);
      encoder.writeCompressedFrame(compressed, pixelCount, w, h, {
        ...(localPalette ? { palette: localPalette } : {}),
        colorDepth: depth,
        delay,
      });
      if (retainedGlobalLength === 0) {
        quantizer.captureGlobalPalette(indexed);
        retainedGlobalLength = paletteLength;
      }
    } else {
      if (!(indexed instanceof Uint8Array) || !palette)
        throw new RangeError('Invalid indexed GIF frame');
      encoder.writeFrame(indexed, w, h, {
        ...(useGlobalPalette ? {} : { palette }),
        colorDepth: gifColorDepth(useGlobalPalette ? globalPalette!.length : palette.length),
        delay,
      });
      if (!globalPalette) globalPalette = palette;
    }
    if (writeStart !== null) {
      const elapsed = Math.max(0, performance.now() - writeStart);
      opts.profileOperation?.('gifFrameWrite', elapsed);
      if (retained) opts.profileOperation?.('gifRetainedFrameWrite', elapsed);
    }
    outputFrames++;
  }

  function prepareIndexedFrame(
    rgbaData: Uint8Array,
    palette: number[][]
  ): { indexed: Uint8Array; palette: number[][]; colorHash: number; indexedBytes: number } {
    const comparisonBytes = lastIndexedData ? GIF_PALETTE_COMPARISON_BYTES : 0;
    assertGifWorkingMemory(encoder.retainedBytes, liveIndexedBytes + pixelCount + comparisonBytes);
    const paletteMapStart = opts.profileOperation ? performance.now() : null;
    const indexed = requireQuantizer().mapPalette(rgbaData, palette);
    if (paletteMapStart !== null) {
      opts.profileOperation?.(
        'gifPaletteMapping',
        Math.max(0, performance.now() - paletteMapStart)
      );
    }
    if (indexed.byteLength !== pixelCount) {
      throw new RangeError(
        `GIF mapper returned ${indexed.byteLength} indices for ${pixelCount} pixels`
      );
    }
    const indexedBytes =
      indexed.buffer instanceof ArrayBuffer ? indexed.buffer.byteLength : indexed.byteLength;
    assertGifWorkingMemory(
      encoder.retainedBytes,
      liveIndexedBytes + indexedBytes + comparisonBytes
    );
    const compact = compactIndexedPalette(indexed, palette);
    return { indexed, ...compact, indexedBytes };
  }

  async function flushPending(endCs: number): Promise<void> {
    if (!lastIndexedData || (!retained && !lastPalette)) return;
    if (!Number.isSafeInteger(endCs) || endCs - pendingStartCs! < GIF_MIN_FRAME_DELAY_CS) {
      throw new RangeError('Invalid GIF presentation duration');
    }
    // This is a representable source interval, established before comparing
    // indexed colors. Duplicate/palette optimization must preserve its timing.
    const establishesGlobalPalette = outputFrames === 0;
    let useGlobalPalette = pendingCompressed
      ? Boolean(pendingUseGlobalPalette)
      : retained
        ? retainedGlobalLength !== 0 &&
          requireQuantizer().remapRetainedGlobal(lastIndexedData as number)
        : globalPalette !== null &&
          remapToGifGlobalPalette(lastIndexedData as Uint8Array, lastPalette!, globalPalette);
    let remainingCs = endCs - pendingStartCs!;
    while (remainingCs > 0) {
      if (signal?.aborted) throw new DOMException('Conversion cancelled', 'AbortError');
      let chunkCs = Math.min(remainingCs, GIF_MAX_FRAME_DELAY_CS);
      if (remainingCs - chunkCs === 1) chunkCs--;
      writeIndexedFrame(
        lastIndexedData,
        chunkCs * 10,
        lastPalette,
        useGlobalPalette,
        pendingCompressed,
        pendingDepth
      );
      if (sink && encoder.hasSealedSegments) await encoder.drainSegments(persistChunk);
      outputTotalDelay += chunkCs;
      // Only the first source image establishes the global table. A later
      // image that failed remapping needs its local table on every record.
      if (establishesGlobalPalette) useGlobalPalette = true;
      remainingCs -= chunkCs;
      if (remainingCs > 0) splitFrames++;
      if ((splitFrames & 63) === 0 && remainingCs > 0) await yieldToMain();
    }
    liveIndexedBytes -= lastIndexedBytes;
    if (retained) requireQuantizer().releaseRetained(lastIndexedData as number);
    lastIndexedBytes = 0;
    lastIndexedData = null;
    lastPalette = null;
    lastColorHash = 0;
    pendingStartUs = null;
    pendingStartCs = null;
    pendingCompressed = undefined;
    pendingDepth = undefined;
    pendingUseGlobalPalette = undefined;
  }

  async function flushDeferredPredecessor(): Promise<void> {
    if (!deferredPredecessor) return;
    const successor: PendingFrame = {
      indexed: lastIndexedData!,
      palette: lastPalette,
      colorHash: lastColorHash,
      indexedBytes: lastIndexedBytes,
      startUs: pendingStartUs!,
      startCs: pendingStartCs!,
      compressed: pendingCompressed,
      depth: pendingDepth,
      useGlobalPalette: pendingUseGlobalPalette,
    };
    const predecessor = deferredPredecessor;
    deferredPredecessor = null;
    lastIndexedData = predecessor.indexed;
    lastPalette = predecessor.palette;
    lastColorHash = predecessor.colorHash;
    lastIndexedBytes = predecessor.indexedBytes;
    pendingStartUs = predecessor.startUs;
    pendingStartCs = predecessor.startCs;
    pendingCompressed = predecessor.compressed;
    pendingDepth = predecessor.depth;
    pendingUseGlobalPalette = predecessor.useGlobalPalette;
    try {
      await flushPending(successor.startCs);
    } finally {
      lastIndexedData = successor.indexed;
      lastPalette = successor.palette;
      lastColorHash = successor.colorHash;
      lastIndexedBytes = successor.indexedBytes;
      pendingStartUs = successor.startUs;
      pendingStartCs = successor.startCs;
      pendingCompressed = successor.compressed;
      pendingDepth = successor.depth;
      pendingUseGlobalPalette = successor.useGlobalPalette;
    }
  }

  const consume = async (
    source: Uint8Array | BorrowedGifFrame,
    _frameDurationMs: number,
    frameNum: number,
    _memoryHandoff: unknown,
    presentation: PresentationInterval
  ) => {
    let pixels = source instanceof Uint8Array ? source : null;
    const releaseInput = () => {
      if (pixels) {
        globalBufferPool.release(pixels);
        pixels = null;
      }
      if (!(source instanceof Uint8Array)) source.release();
    };
    if (signal?.aborted) {
      releaseInput();
      throw new DOMException('Cancelled', 'AbortError');
    }

    totalInputFrames = frameNum;

    // The decoder assigns this zero-based index before cadence selection,
    // so the indices delivered here can have gaps.
    if (frameNum % 5 === 0) {
      try {
        await yieldToMain();
      } catch (error) {
        releaseInput();
        throw error;
      }
    }
    if (signal?.aborted) {
      releaseInput();
      throw new DOMException('Cancelled', 'AbortError');
    }

    if (
      !Number.isSafeInteger(presentation.startUs) ||
      !Number.isSafeInteger(presentation.endUs) ||
      presentation.startUs < 0 ||
      presentation.endUs <= presentation.startUs
    ) {
      releaseInput();
      throw new RangeError('Invalid GIF presentation interval');
    }

    // ── Dynamic decimation based on memory pressure ──
    const shouldSkip = decimationController.shouldSkip(frameNum);

    if (shouldSkip) {
      // The next selected source timestamp extends the preceding hold.
      releaseInput();
      return;
    }

    const frameStartCs = gifTimeCs(presentation.startUs);
    // A new distinct image cannot be displayed for less than 2cs. Keep
    // the pending image and omit this source sample; a later sample may
    // still be admitted at its own timestamp. Rounded absolute starts
    // shift admitted boundaries by at most 5ms without cumulative drift.
    if (pendingStartCs !== null && frameStartCs - pendingStartCs < GIF_MIN_FRAME_DELAY_CS) {
      releaseInput();
      return;
    }

    try {
      // A predecessor is retained only until another representable sample
      // proves that its successor has a full 2cs hold.
      if (deferredPredecessor) await flushDeferredPredecessor();

      const projectedEndCs = Math.max(
        gifTimeCs(presentation.endUs),
        frameStartCs + GIF_MIN_FRAME_DELAY_CS
      );
      const deferPredecessor =
        lastIndexedData !== null &&
        firstPendingStartUs !== null &&
        (outputTotalDelay + projectedEndCs - pendingStartCs!) * 10 -
          (presentation.endUs - firstPendingStartUs) / 1000 >
          20;
      if (lastIndexedData && !retained) {
        // A second index is optional. If the aggregate guard cannot
        // admit it, flush first and take the original one-index path.
        try {
          assertGifWorkingMemory(
            encoder.retainedBytes,
            liveIndexedBytes + pixelCount + GIF_PALETTE_COMPARISON_BYTES
          );
        } catch (error) {
          if (!(error instanceof Error) || !/memory/i.test(error.message)) throw error;
          // If this may be the terminal scene, retaining its predecessor
          // is necessary to coalesce the endpoint without inflating it.
          if (deferPredecessor) {
            releaseInput();

            return;
          }
          await flushPending(frameStartCs);
        }
      }
      if (!lastIndexedData) assertCanWriteOutputFrame();
      assertGifWorkingMemory(encoder.retainedBytes, liveIndexedBytes);
      const pixelPreparationStart = opts.profileOperation ? performance.now() : null;
      const quantizer = requireQuantizer();
      let exactRgba =
        source instanceof Uint8Array
          ? null
          : await quantizer.prepareNative?.(source.frame, w, h, ditherStrength);
      if (!exactRgba) {
        if (!(source instanceof Uint8Array)) pixels = await source.readFallback();
        if (!pixels || pixels.byteLength < exactRgbaBytes)
          throw new RangeError('Decoded RGBA buffer is too small for the GIF geometry');
        exactRgba = pixels.subarray(0, exactRgbaBytes);
        quantizer.prepare(exactRgba, w, h, ditherStrength);
      }
      releaseInput();

      if (pixelPreparationStart !== null) {
        opts.profileOperation?.(
          'gifPixelPreparation',
          Math.max(0, performance.now() - pixelPreparationStart)
        );
      }

      // Quantize independently; only an exact post-quantization match may
      // extend the pending frame's source presentation interval.
      const quantizationStart = opts.profileOperation ? performance.now() : null;
      const framePalette = retained
        ? quantizer.quantizePreparedRetained(maxColors)
        : quantizer.quantizePrepared(maxColors);
      if (quantizationStart !== null) {
        opts.profileOperation?.(
          'gifQuantization',
          Math.max(0, performance.now() - quantizationStart)
        );
      }
      const retainedMappingStart = retained && opts.profileOperation ? performance.now() : null;
      const candidate = retained
        ? {
            indexed: quantizer.mapRetained(exactRgba, framePalette as number),
            palette: null,
            colorHash: 0,
            indexedBytes: 0,
          }
        : prepareIndexedFrame(exactRgba, framePalette as number[][]);
      if (retained) retainedMappedFrames++;
      if (retainedMappingStart !== null) {
        const elapsed = Math.max(0, performance.now() - retainedMappingStart);
        opts.profileOperation?.('gifPaletteMapping', elapsed);
        opts.profileOperation?.('gifRetainedIndexMapping', elapsed);
      }
      const precedingIndexedBytes = liveIndexedBytes;
      liveIndexedBytes += candidate.indexedBytes;
      comparisonWorkingBytes = !retained && lastIndexedData ? GIF_PALETTE_COMPARISON_BYTES : 0;
      if (
        lastIndexedData &&
        (retained
          ? quantizer.sameRetainedPixels(lastIndexedData as number, candidate.indexed as number)
          : lastPalette &&
            sameExpandedGifPixels(
              lastIndexedData as Uint8Array,
              lastPalette,
              lastColorHash,
              candidate.indexed as Uint8Array,
              candidate.palette!,
              candidate.colorHash
            ))
      ) {
        if (retained) quantizer.releaseRetained(candidate.indexed as number);
        liveIndexedBytes = precedingIndexedBytes;
        comparisonWorkingBytes = 0;
      } else {
        if (lastIndexedData && deferPredecessor) {
          deferredPredecessor = {
            indexed: lastIndexedData,
            palette: lastPalette,
            colorHash: lastColorHash,
            indexedBytes: lastIndexedBytes,
            startUs: pendingStartUs!,
            startCs: pendingStartCs!,
          };
        } else if (lastIndexedData) {
          await flushPending(frameStartCs);
        }
        lastIndexedData = retained
          ? quantizer.promoteRetained(candidate.indexed as number)
          : candidate.indexed;
        lastPalette = candidate.palette;
        lastColorHash = candidate.colorHash;
        lastIndexedBytes = candidate.indexedBytes;
        comparisonWorkingBytes = 0;
        pendingStartUs = presentation.startUs;
        pendingStartCs = frameStartCs;
        firstPendingStartUs ??= presentation.startUs;
      }
    } finally {
      releaseInput();
    }

    opts.onOutputSizeWarning?.(
      projectsOverOutputBudget(
        persistedBytes + encoder.outputBytes,
        outputFrames,
        outputTotalDelay * 10,
        clipMs,
        sink ? (opts.maxOutputBytes ?? Infinity) : outputLimits.maxOutputBytes
      )
    );
    // Report encoding progress (50~90% range in pipeline)
    if (opts.onFrameEncoded) {
      opts.onFrameEncoded(encodeIdx + 1, estimatedTotalFrames);
    }

    encodeIdx++;
  };

  const consumeOrderedWorkerResult = async (result: GifEncodedWorkerResult): Promise<void> => {
    const { presentation, frameNum } = result;
    totalInputFrames = frameNum;
    const frameStartCs = gifTimeCs(presentation.startUs);
    if (pendingStartCs !== null && frameStartCs - pendingStartCs < GIF_MIN_FRAME_DELAY_CS) {
      return;
    }
    if (deferredPredecessor) await flushDeferredPredecessor();
    const projectedEndCs = Math.max(
      gifTimeCs(presentation.endUs),
      frameStartCs + GIF_MIN_FRAME_DELAY_CS
    );
    const deferPredecessor =
      lastIndexedData !== null &&
      firstPendingStartUs !== null &&
      (outputTotalDelay + projectedEndCs - pendingStartCs!) * 10 -
        (presentation.endUs - firstPendingStartUs) / 1000 >
        20;
    if (!lastIndexedData) assertCanWriteOutputFrame();

    const comparePalette = result.useGlobalPalette
      ? (parallelPool?.currentGlobalPalette ?? globalPalette ?? result.palette)
      : result.palette;
    const lastComparePalette =
      pendingUseGlobalPalette && (parallelPool?.currentGlobalPalette ?? globalPalette)
        ? (parallelPool?.currentGlobalPalette ?? globalPalette!)
        : lastPalette;

    const indexedBytes =
      result.indexed.buffer instanceof ArrayBuffer
        ? result.indexed.buffer.byteLength
        : result.indexed.byteLength;
    const precedingIndexedBytes = liveIndexedBytes;
    liveIndexedBytes += indexedBytes;
    if (
      lastIndexedData instanceof Uint8Array &&
      lastComparePalette &&
      sameExpandedGifPixels(
        lastIndexedData,
        lastComparePalette,
        lastColorHash,
        result.indexed,
        comparePalette,
        result.colorHash
      )
    ) {
      liveIndexedBytes = precedingIndexedBytes;
    } else {
      if (lastIndexedData && deferPredecessor) {
        deferredPredecessor = {
          indexed: lastIndexedData,
          palette: lastPalette,
          colorHash: lastColorHash,
          indexedBytes: lastIndexedBytes,
          startUs: pendingStartUs!,
          startCs: pendingStartCs!,
          compressed: pendingCompressed,
          depth: pendingDepth,
          useGlobalPalette: pendingUseGlobalPalette,
        };
      } else if (lastIndexedData) {
        await flushPending(frameStartCs);
      }
      lastIndexedData = result.indexed;
      lastPalette = result.palette;
      lastColorHash = result.colorHash;
      lastIndexedBytes = indexedBytes;
      pendingStartUs = presentation.startUs;
      pendingStartCs = frameStartCs;
      pendingCompressed = result.compressed;
      pendingDepth = result.depth;
      pendingUseGlobalPalette = result.useGlobalPalette;
      firstPendingStartUs ??= presentation.startUs;
    }
    wasmCapacity = Math.max(wasmCapacity, result.wasmCapacity);

    opts.onOutputSizeWarning?.(
      projectsOverOutputBudget(
        persistedBytes + encoder.outputBytes,
        outputFrames,
        outputTotalDelay * 10,
        clipMs,
        sink ? (opts.maxOutputBytes ?? Infinity) : outputLimits.maxOutputBytes
      )
    );
    if (opts.onFrameEncoded) {
      opts.onFrameEncoded(encodeIdx + 1, estimatedTotalFrames);
    }
    encodeIdx++;
  };

  try {
    if (typeof Worker !== 'undefined' && !sourcePlan && estimatedFrames >= 4) {
      parallelPool = await GifWorkerPool.create({
        width: w,
        height: h,
        estimatedFrames,
        assertMemory: (additionalBytes) =>
          assertGifWorkingMemory(encoder.retainedBytes, liveIndexedBytes + additionalBytes),
        precompiledModule: sharedModulePromise ?? compileGifScalarModule(signal),
        onOrderedResult: consumeOrderedWorkerResult,
        signal,
      });
    }
    if (!parallelPool) {
      quantizePalette = await createGifScalarQuantizer(
        (oldBytes, newBytes) =>
          assertGifWorkingMemory(
            encoder.retainedBytes,
            liveIndexedBytes + comparisonWorkingBytes,
            oldBytes + newBytes
          ),
        (bytes) => {
          wasmCapacity = bytes;
        },
        signal,
        opts.profileOperation || opts.profileCopyPath
          ? (milliseconds, format) => {
              opts.profileOperation?.('pixelCopy', milliseconds);
              opts.profileCopyPath?.(format);
            }
          : undefined,
        sharedModulePromise
      );
      retained = quantizePalette.enableRetained?.(pixelCount) ?? false;
    }
    const activeParallelPool = parallelPool;
    const parallelConsume = activeParallelPool
      ? async (
          source: Uint8Array | BorrowedGifFrame,
          _frameDurationMs: number,
          frameNum: number,
          _memoryHandoff: unknown,
          presentation: PresentationInterval
        ): Promise<void> => {
          if (signal?.aborted) {
            if (source instanceof Uint8Array) globalBufferPool.release(source);
            else source.release();
            throw new DOMException('Cancelled', 'AbortError');
          }
          const shouldSkip = decimationController.shouldSkip(frameNum);
          if (shouldSkip) {
            if (source instanceof Uint8Array) globalBufferPool.release(source);
            else source.release();
            return;
          }
          if (!(source instanceof Uint8Array)) {
            const fallback = await source.readFallback();
            source.release();
            if (!fallback || fallback.byteLength < exactRgbaBytes) {
              if (fallback) globalBufferPool.release(fallback);
              throw new RangeError('Decoded RGBA buffer is too small for the GIF geometry');
            }
            await activeParallelPool.submitFrame(
              fallback,
              w,
              h,
              maxColors,
              ditherStrength,
              frameNum,
              presentation
            );
            return;
          }
          await activeParallelPool.submitFrame(
            source,
            w,
            h,
            maxColors,
            ditherStrength,
            frameNum,
            presentation
          );
        }
      : consume;

    const reservedSource = sourcePlan;
    // Decode frames with a streaming callback and retain at most two pending indices.
    const {
      totalInputFrames: totalDecoded,
      skippedByDecimation: decoderSkippedByDecimation,
      smartSkipped: decoderSmartSkipped,
      sourceTotalMs: decodedSourceTotalMs,
      presentationEndUs,
      consumedChunks,
      decodedFrames,
      selectedFrames,
    } = await decodeFrames(
      demux,
      {
        width: w,
        height: h,
        frameDecimation,
        minimumSourceFrameGap: opts.minimumSourceFrameGap,
        manualFps: opts.manualFps,
        pressureTargetFps: opts.pressureTargetFps,
        pressureCadenceRatio: opts.pressureCadenceRatio,
        hwAccel: 'prefer-hardware',
        smartFrameSkip: opts.smartFrameSkip,
        ...(!reservedSource
          ? {}
          : {
              paddedGifSource: {
                bytes: reservedSource.sourceBytes,
                maxCodedWidth: reservedSource.maxCodedWidth,
                configuredAboveCap: reservedSource.configuredAboveCap,
                wider: reservedSource.wider && {
                  bytes: reservedSource.wider.sourceBytes,
                  maxCodedWidth: reservedSource.wider.maxCodedWidth,
                },
                reserve(bytes) {
                  paddedDecodeBytes =
                    bytes === reservedSource.wider?.sourceBytes
                      ? reservedSource.wider.frameBytes
                      : reservedSource.frameBytes;
                  assertGifWorkingMemory(encoder.retainedBytes);
                },
              },
            }),
        pixelFormat: 'rgba',
        directCanvasScale: true,
        skipAlphaNormalization: true,
        stagedCopyLookahead: Boolean(activeParallelPool),
        profileOperation: opts.profileOperation,
        profileCopyPath: opts.profileCopyPath,
        onFrameDecoded: (nativeFrameCount, total) => {
          estimatedTotalFrames = total;
          // Forward the decoder's bounded, selection-independent observations.
          opts.onFrameDecoded?.(nativeFrameCount, total);
        },
        onFrameAvailable: parallelConsume,
        gifPrecompiledModule: sharedModulePromise,
        ...(activeParallelPool &&
        (opts.smartFrameSkip ?? 'off') === 'off' &&
        typeof VideoFrame !== 'undefined'
          ? {
              onSelectedVideoFrame: async (
                frame,
                _frameDurationMs,
                frameNum,
                _memoryHandoff,
                presentation
              ) => {
                if (signal?.aborted) {
                  frame.close();
                  throw new DOMException('Cancelled', 'AbortError');
                }
                if (decimationController.shouldSkip(frameNum)) {
                  frame.close();
                  return;
                }
                await activeParallelPool.submitVideoFrame(
                  frame,
                  w,
                  h,
                  maxColors,
                  ditherStrength,
                  frameNum,
                  presentation,
                  demux.rotation ?? 0
                );
              },
            }
          : {}),
        ...(!activeParallelPool && retained && typeof quantizePalette?.prepareNative === 'function'
          ? { onSelectedGifFrame: consume }
          : {}),
      },
      signal
    );
    if (activeParallelPool) {
      await activeParallelPool.flush();
      activeParallelPool.retire();
      parallelPool = null;
    }
    // The resize canvas remains cached in this realm until pipeline cleanup.
    if (paddedDecodeBytes > 0) paddedDecodeBytes = exactRgbaBytes;
    sourceTotalMs = decodedSourceTotalMs;

    totalInputFrames = totalDecoded;
    skippedByDecimation = decoderSkippedByDecimation;
    smartSkipped = decoderSmartSkipped;

    if (encodeIdx === 0) {
      throw new Error('No frames decoded for GIF encoding');
    }
    if (signal?.aborted) throw new DOMException('Conversion cancelled', 'AbortError');

    if (lastIndexedData) {
      if (!Number.isSafeInteger(presentationEndUs)) {
        throw new RangeError('Missing GIF presentation end');
      }
      if (presentationEndUs < pendingStartUs!) {
        throw new RangeError('Invalid GIF presentation end');
      }
      const finalEndCs = Math.max(
        gifTimeCs(presentationEndUs),
        pendingStartCs! + GIF_MIN_FRAME_DELAY_CS
      );
      // The decode callback may have installed this predecessor; TypeScript
      // cannot see assignments made through that callback.
      const terminalPredecessor = deferredPredecessor as PendingFrame | null;
      if (terminalPredecessor) {
        const projectedDurationMs =
          (outputTotalDelay + finalEndCs - terminalPredecessor.startCs) * 10;
        const sourceDurationMs = (presentationEndUs - firstPendingStartUs!) / 1000;
        if (projectedDurationMs - sourceDurationMs > 20) {
          // A minimum 2cs terminal record would exceed the clip's 20ms
          // endpoint allowance. Keep the prior image through the rounded end;
          // no source image is introduced before its presentation timestamp.
          liveIndexedBytes -= lastIndexedBytes;
          if (retained) requireQuantizer().releaseRetained(lastIndexedData as number);
          lastIndexedData = terminalPredecessor.indexed;
          lastPalette = terminalPredecessor.palette;
          lastColorHash = terminalPredecessor.colorHash;
          lastIndexedBytes = terminalPredecessor.indexedBytes;
          pendingStartUs = terminalPredecessor.startUs;
          pendingStartCs = terminalPredecessor.startCs;
          pendingCompressed = terminalPredecessor.compressed;
          pendingDepth = terminalPredecessor.depth;
          pendingUseGlobalPalette = terminalPredecessor.useGlobalPalette;
          deferredPredecessor = null;
          await flushPending(gifTimeCs(presentationEndUs));
        } else {
          await flushDeferredPredecessor();
          await flushPending(finalEndCs);
        }
      } else {
        // A single minimum 2cs record may extend a short whole clip by 20ms.
        await flushPending(finalEndCs);
      }
    }

    // The tail index is no longer needed during GIF stream finalization,
    // which may allocate a second output-sized buffer.
    lastIndexedData = null;
    liveIndexedBytes = 0;
    comparisonWorkingBytes = 0;
    const finalizationStart = opts.profileOperation ? performance.now() : null;
    encoder.finish();
    let result: Uint8Array | Blob | number;
    if (sink) {
      await encoder.drainSegments(persistChunk);
      signal?.throwIfAborted();
      assertGifWorkingMemory(encoder.retainedBytes + 2 * BYTES_PER_MB);
      await sink.publish(persistedBytes, signal);
      result = persistedBytes;
    } else if (output === 'blob') {
      result = encoder.takeBlob();
      if (finalizationStart !== null)
        opts.profileOperation?.('muxFinalization', performance.now() - finalizationStart);
    } else {
      if (finalizationStart !== null)
        opts.profileOperation?.('muxFinalization', performance.now() - finalizationStart);
      const finalCopyPeakBytes = encoder.retainedBytes + encoder.bytesView().byteLength;
      if (
        !Number.isSafeInteger(finalCopyPeakBytes) ||
        finalCopyPeakBytes > outputLimits.maxOutputBytes
      ) {
        throw new OutputLimitError('gif', 'byte', outputLimits.maxOutputBytes);
      }
      assertGifWorkingMemory(finalCopyPeakBytes);
      const copyStart = opts.profileOperation ? performance.now() : null;
      result = encoder.bytes();
      if (copyStart !== null) opts.profileOperation?.('outputCopy', performance.now() - copyStart);
    }
    const outputBytes =
      typeof result === 'number'
        ? result
        : result instanceof Blob
          ? result.size
          : result.byteLength;
    const totalElapsed = (performance.now() - startTime) / 1000;
    opts.onEncodingComplete?.({
      consumedChunks,
      decodedFrames,
      selectedFrames,
      encodedFrames: encodeIdx,
      emittedFrames: outputFrames,
      gifRetainedMappedFrames: retainedMappedFrames,
      gifRetainedImageDataWrites: retained ? outputFrames : 0,
      gifRetainedWasmCapacityBytes: retained ? wasmCapacity : 0,
      ...(activeParallelPool ? { gifPooledWasmCapacityBytes: wasmCapacity } : {}),
    });

    logger.info('encoders', 'GIF encoding complete', {
      decodedFrames: totalInputFrames,
      keptFrames: encodeIdx,
      totalFrames: demux.totalFrames,
      outputBytes,
      fps: Math.round(encodeIdx / totalElapsed),
      duration: `${totalElapsed.toFixed(2)}s`,
      resolution: `${w}×${h}`,
      quality: opts.quality,
      maxColors,
      frameDecimation,
      skippedByDecimation,
      smartSkipped,
      splitFrames,
      sourceDurationMs: Math.round(sourceTotalMs),
      outputDurationCs: Math.round(outputTotalDelay),
      timingErrorCs: Math.round(outputTotalDelay - Math.round(sourceTotalMs / 10)),
      dynamicSkipCount: decimationController.getSkipCount(),
    });
    logger.info('encoders', '  │  └─ GIF: encode finished', {
      keptFrames: encodeIdx,
      outputBytes,
      duration: `${totalElapsed.toFixed(2)}s`,
      skippedByDecimation,
      smartSkipped,
    });

    return result;
  } finally {
    parallelPool?.retire();
    lastIndexedData = null;
    liveIndexedBytes = 0;
    comparisonWorkingBytes = 0;
  }
}
