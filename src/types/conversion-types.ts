// SPDX-License-Identifier: MIT
// Copyright (c) 2025-2026 PiesP

import type { OwnedInputIndexSnapshot } from '@services/owned-input-index-cache';

/**
 * Conversion Types
 *
 * Type definitions for video conversion operations, including formats, quality
 * settings, conversion results, and error handling.
 * These types are used throughout the conversion pipeline to ensure type safety.
 */

/**
 * Supported output formats
 *
 * - `gif`: Animated GIF format (widely supported, larger file sizes)
 * - `webp`: Animated WebP format (better compression, modern browsers)
 * @example
 * const format: ConversionFormat = 'gif';
 */
export const CONVERSION_FORMATS = ['gif', 'webp'] as const;
export type ConversionFormat = (typeof CONVERSION_FORMATS)[number];

export const isConversionFormat = (value: unknown): value is ConversionFormat =>
  typeof value === 'string' && CONVERSION_FORMATS.some((format) => format === value);

/**
 * Decoder configuration with container presentation dimensions.
 *
 * displayAspectWidth/Height are standard WebCodecs fields supplied by the owned
 * demuxer. displayWidth/Height are optional container-derived presentation hints
 * accepted by the frame dimension resolver.
 */
export interface ContainerVideoDecoderConfig extends VideoDecoderConfig {
  displayAspectWidth?: number;
  displayAspectHeight?: number;
  displayWidth?: number;
  displayHeight?: number;
}

/** Clockwise container rotation applied when presenting decoded video frames. */
export type VideoRotation = 0 | 90 | 180 | 270;

/**
 * Conversion quality levels
 *
 * - `low`: Fastest conversion, lower quality (e.g., fewer colors for GIF)
 * - `medium`: Balanced quality and speed
 * - `high`: Best quality, slower conversion (e.g., full color palette for GIF)
 *
 * @example
 * const quality: ConversionQuality = 'high';
 */
export const CONVERSION_QUALITIES = ['low', 'medium', 'high'] as const;
export type ConversionQuality = (typeof CONVERSION_QUALITIES)[number];

export const isConversionQuality = (value: unknown): value is ConversionQuality =>
  typeof value === 'string' && CONVERSION_QUALITIES.some((quality) => quality === value);

/**
 * Video scaling factor
 *
 * - `0.25`: Quarter size (6.25% of original pixels)
 * - `480p`, `720p`: Fit inside the selected box, preserving orientation and aspect.
 * - `0.5`: Half size (25% of original pixels)
 * - `0.75`: Three-quarters size (56% of original pixels)
 * - `1.0`: Original size (100% of original pixels)
 *
 * Scaling down can significantly reduce conversion time and output file size.
 *
 * @example
 * const scale: ConversionScale = 0.75;
 */
export const CONVERSION_SCALES = [0.25, 0.5, 0.75, 1.0, '480p', '720p'] as const;
export type ConversionScale = (typeof CONVERSION_SCALES)[number];

export const isConversionScale = (value: unknown): value is ConversionScale =>
  CONVERSION_SCALES.some((scale) => scale === value);

export function scaleLabel(scale: ConversionScale): string {
  return typeof scale === 'number' ? `${scale * 100}%` : scale;
}

/** Resolve the preset for this file only. Never enlarge a smaller source. */
export function resolveScale(
  scale: ConversionScale,
  source: Pick<VideoMetadata, 'width' | 'height'> | null
): number {
  if (typeof scale === 'number') return scale;
  if (!source) return 1;
  const long = Math.max(source.width, source.height);
  const short = Math.min(source.width, source.height);
  const [maxLong, maxShort] = scale === '720p' ? [1280, 720] : [854, 480];
  return Math.min(1, maxLong / long, maxShort / short);
}

/**
 * Smart frame skip mode — controls similarity-based frame deduplication.
 *
 * Uses bounded RGB tile statistics with color extrema and spatial safeguards.
 * This approximate policy can omit subtle changes; exact output optimization
 * and validation use separate full-pixel or encoded-byte equality checks.
 *
 * - `off`: No similarity-based skipping (fixed cadence only, default)
 * - `low`: Conservative motion threshold (1.5)
 * - `medium`: Balanced motion threshold (3)
 * - `high`: Aggressive motion threshold (6)
 * - `adaptive`: Motion-dependent cadence within the requested resource floor
 */
export const SMART_FRAME_SKIP_MODES = ['off', 'low', 'medium', 'high', 'adaptive'] as const;
export type SmartFrameSkipMode = (typeof SMART_FRAME_SKIP_MODES)[number];

export const isSmartFrameSkipMode = (value: unknown): value is SmartFrameSkipMode =>
  typeof value === 'string' && SMART_FRAME_SKIP_MODES.some((mode) => mode === value);

export const MANUAL_FRAME_RATES = {
  gif: [8, 12, 15, 20],
  webp: [12, 15, 18, 24, 30, 60],
} as const;

export type GifFps = (typeof MANUAL_FRAME_RATES.gif)[number];
export type WebpFps = (typeof MANUAL_FRAME_RATES.webp)[number];

export function isManualFps<F extends ConversionFormat>(
  format: F,
  value: unknown
): value is (typeof MANUAL_FRAME_RATES)[F][number] {
  return MANUAL_FRAME_RATES[format].some((fps) => value === fps);
}

/**
 * User-selected conversion settings
 *
 * Complete configuration for video conversion including output format,
 * quality level, and scaling factor. These settings are persisted to
 * localStorage and used for all conversions.
 *
 * @example
 * const settings: ConversionSettings = {
 *   format: 'gif',
 *   quality: 'high',
 *   scale: 1.0
 * };
 */
export interface ConversionSettings {
  /** Output format (gif or webp) */
  format: ConversionFormat;
  /** Quality level (low, medium, high) */
  quality: ConversionQuality;
  /** Per-format frame rate choices. Omission preserves the quality preset cadence. */
  gifFps?: GifFps | undefined;
  webpFps?: WebpFps | undefined;
  /** Relative scale or output size preset */
  scale: ConversionScale;
  /** Trim start in seconds (0 = beginning of video) */
  trimStart: number;
  /** Trim end in seconds (0 = end of video) */
  trimEnd: number;
  /** Smart frame skip mode — similarity-based frame deduplication */
  smartFrameSkip: SmartFrameSkipMode;
  /** Total plays, including the first; zero or omitted means forever. */
  playCount?: number | undefined;
}

/**
 * Conversion result with metadata
 *
 * Complete record of a successful conversion including the output blob,
 * original file information, conversion settings, and performance metrics.
 * Results are stored in conversion stores for download and preview.
 *
 * @example
 * const result: ConversionResult = {
 *   id: crypto.randomUUID(),
 *   outputBlob: new Blob([...], { type: 'image/gif' }),
 *   originalName: 'video.mp4',
 *   originalSize: 1024000,
 *   outputWidth: 1920,
 *   outputHeight: 1080,
 *   createdAt: performance.now(),
 *   settings: { format: 'gif', quality: 'high', scale: 1.0 },
 *   conversionDurationSeconds: 12.5
 * };
 */
export interface ConversionResult {
  /** Unique identifier (UUID) */
  id: string;
  /** Converted video blob */
  outputBlob: Blob;
  /** Original video filename */
  originalName: string;
  /** Original file size in bytes */
  originalSize: number;
  /** Encoded output width in pixels */
  outputWidth: number;
  /** Encoded output height in pixels */
  outputHeight: number;
  /** Timestamp when conversion completed */
  createdAt: number;
  /** Settings used for this conversion */
  settings: ConversionSettings;
  /** Time taken to convert (seconds) */
  conversionDurationSeconds?: number;
}

/**
 * Conversion error classification
 *
 * Categories of errors that can occur during conversion, used to provide
 * context-specific error messages and suggestions to the user.
 *
 * - `memory`: Out of memory or memory limit reached
 * - `resolution`: Decoded frame exceeds the dimension limit
 * - `format`: Unsupported video format
 * - `codec`: Unsupported video codec
 * - `general`: Other errors (catch-all)
 */
export type ConversionErrorType =
  | 'memory'
  | 'outputSize'
  | 'gifOutputSize'
  | 'outputFrames'
  | 'inputPackets'
  | 'resolution'
  | 'format'
  | 'codec'
  | 'timeout'
  | 'storage'
  | 'storageQuota'
  | 'storageLoad'
  | 'general';

/** Structured error code for programmatic handling */
export type ErrorCode =
  | 'CODEC_NOT_SUPPORTED'
  | 'OUT_OF_MEMORY'
  | 'OUTPUT_BYTE_LIMIT'
  | 'OUTPUT_FRAME_LIMIT'
  | 'INPUT_PACKET_LIMIT'
  | 'FRAME_DIMENSION_LIMIT'
  | 'DECODER_ERROR'
  | 'ENCODER_ERROR'
  | 'CANCELLED'
  | 'TIMEOUT'
  | 'STORED_RESULT_LOST'
  | 'STORAGE_QUOTA_EXCEEDED'
  | 'GIF_STORAGE_LOAD_FAILED'
  | 'CORRUPT_OUTPUT'
  | 'UNKNOWN';

/**
 * Detailed error context for conversion failures
 *
 * Extended error information including type classification, original error
 * message, timestamp, suggested resolution, and diagnostic data (settings,
 * conversion phase). Used to provide user-friendly error
 * messages and debugging information.
 */
export interface ErrorContext {
  /** Error type classification */
  type: ConversionErrorType;
  /** Structured error code for programmatic handling */
  code: ErrorCode;
  /** An explicit recovery action for a failure with its own retry policy. */
  recovery?: 'retry' | 'singleWebpTask';
  /** Original error message */
  originalError: string;
  /** When error occurred (milliseconds since epoch) */
  timestamp: number;
  /** User-friendly suggestion for resolution */
  suggestion?: string | undefined;
  /** Settings used for failed conversion */
  conversionSettings?: ConversionSettings | undefined;
  /** Which phase of conversion failed (e.g., 'decoding', 'encoding') */
  phase?: string | undefined;
}
/**
 *
 * Video file properties extracted during analysis phase. Used to validate
 * the video, calculate timeouts, detect performance issues, and provide
 * information to the user.
 *
 * @example
 * const metadata: VideoMetadata = {
 *   width: 1920,
 *   height: 1080,
 *   duration: 10.5,
 *   codec: 'h264',
 *   framerate: 30,
 *   bitrate: 5000000
 * };
 */
export interface VideoMetadata {
  /** Video width in pixels */
  width: number;
  /** Video height in pixels */
  height: number;
  /** Video duration in seconds */
  duration: number;
  /** Video codec (e.g., 'h264', 'vp9', 'hevc') */
  codec: string;
  /** Frame rate (frames per second) */
  framerate: number;
  /** Video bitrate (bits per second) */
  bitrate: number;
  /** VideoDecoderConfig for WebCodecs (set after successful extraction) */
  config?: VideoDecoderConfig;
  /** Clockwise presentation rotation declared by the container. */
  rotation?: VideoRotation;
}

/** Decoder inputs retained by one admitted conversion, without UI-only metadata. */
export type PrecomputedVideoMetadata = Readonly<
  Pick<VideoMetadata, 'config' | 'duration' | 'framerate' | 'rotation'>
>;

// ---------------------------------------------------------------------------
// Pipeline types (phase, progress, request)
// ---------------------------------------------------------------------------

/** Callback type for conversion progress updates (shared across all encoders) */
export type ProgressCallback = (progress: ConversionProgress) => void;

export interface ConversionRequest {
  /** Full file content for worker/legacy paths. Omit when inputBlob is provided. */
  inputBuffer?: ArrayBuffer | undefined;
  /** File as Blob — enables bounded range reads without a full input copy */
  inputBlob?: Blob | undefined;
  /** One conversion-owned logical index copy, distinct from the selected-file master. */
  indexSnapshot?: OwnedInputIndexSnapshot | undefined;
  /** Omit for programmatic callers that need demux to extract metadata once. */
  preComputedMetadata?: PrecomputedVideoMetadata | undefined;
  fileName: string;
  format: ConversionFormat;
  quality: ConversionQuality;
  scale: number;
  trimStart: number;
  trimEnd: number;
  maxMemoryMB: number;
  /** Hard ceiling for frames emitted into the encoded output. */
  maxFrames?: number | undefined;
  /** Hard ceiling for cumulative encoded output bytes. */
  maxOutputBytes?: number | undefined;
  /** Explicit integer source-frame gap (overrides automatic cadence). */
  forceDecimation?: number | undefined;
  /** Explicit presentation target independent of source FPS and sample index. */
  manualFps?: number | undefined;
  /** Additional fractional presentation-time restriction from critical memory pressure. */
  memoryPressureCadenceRatio?: number | undefined;
  /** An absolute cadence ceiling for this job under critical memory pressure. */
  memoryPressureTargetFps?: number | undefined;
  /** Smart frame skip mode — similarity-based frame deduplication */
  smartFrameSkip?: SmartFrameSkipMode | undefined;
  /** Total plays (zero or omitted means forever). */
  playCount?: number | undefined;
}

/** Progress phase identifier for pipeline operations and UI display */
export type ProgressPhase = 'demuxing' | 'decoding' | 'encoding' | 'assembling';

export interface ConversionProgress {
  outputSizeWarning?: boolean | undefined;
  phase: ProgressPhase;
  progress: number;
  fps: number;
  etaSeconds: number | null;
  memoryMB: number | null;
  /** Conversion-owned byte estimate; separate from measured JS heap. */
  accountedMemoryMB?: number | undefined;
  consumedChunks?: number | undefined;
  decodedFrames?: number | undefined;
  selectedFrames?: number | undefined;
  encodedFrames?: number | undefined;
  emittedFrames?: number | undefined;
  gifRetainedMappedFrames?: number | undefined;
  gifRetainedImageDataWrites?: number | undefined;
  gifRetainedWasmCapacityBytes?: number | undefined;
  gifPooledWasmCapacityBytes?: number | undefined;
  currentFrame?: number | undefined;
  totalFrames?: number | undefined;
  outputFrames?: number | undefined;
  elapsedMs?: number | undefined;
}
