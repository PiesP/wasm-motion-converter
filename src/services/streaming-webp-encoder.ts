// SPDX-License-Identifier: MIT
// Copyright (c) 2025-2026 PiesP

/**
 * Bounded animated WebP writer shared by native Canvas, Worker and WASM encoders.
 *
 * Accept opaque full-canvas VP8 keyframes from the selected encoder and append
 * owned ANMF records to a bounded RIFF/WEBP output. Presentation timing and
 * duplicate coalescing remain independent of the keyframe encoder. Borrowed
 * encoder bytes are copied before their source storage may be reused.
 */

import { VP8_FOURCC as SHARED_VP8_FOURCC, VP8X_FOURCC } from '@utils/constants';
import { resolvePlayCount } from '@utils/playback-count';

import type { ProfileOperationRecorder } from './conversion-profiler';
import type { OutputLimitOverrides, OutputLimits } from './output-limits';
import { OutputLimitError, projectsOverOutputBudget, resolveOutputLimits } from './output-limits';
import type { PresentationInterval } from './presentation-timing';
import { validateVp8Frame } from './webp-bitstream';

const ZERO_PAD_BYTE = new Uint8Array(1);

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  const len = a.length;
  if (len !== b.length) return false;
  let i = 0;
  if (len >= 4 && (a.byteOffset & 3) === 0 && (b.byteOffset & 3) === 0) {
    const words = len >>> 2;
    const wa = new Uint32Array(a.buffer, a.byteOffset, words);
    const wb = new Uint32Array(b.buffer, b.byteOffset, words);
    for (let w = 0; w < words; w++) {
      if (wa[w] !== wb[w]) return false;
    }
    i = words << 2;
  }
  for (; i < len; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Streaming animated WebP muxer.
 *
 * At most one presentation awaits its display duration. Completed RIFF
 * chunks accumulate until finish() builds a Blob and reads its bytes.
 * The Blob and returned ArrayBuffer can coexist during that read.
 *
 * Usage:
 *   const muxer = new StreamingWebpMuxer(width, height);
 *   for (const frame of frames) {
 *     muxer.addPresentationFrame(frame.bitstream, frame.timing);
 *   }
 *   muxer.finishPresentation(presentationEndUs);
 *   const result = await muxer.finish();
 */
export class StreamingWebpMuxer {
  // Ordinary image viewers replace holds <=10ms with 100ms. Coalesce dense
  // presentations against absolute PTS instead of stretching every frame.
  private static readonly MIN_PRESENTATION_HOLD_MS = 11;
  private pending: { bitstream: Uint8Array<ArrayBuffer>; startUs: number } | null = null;
  private lastPresentationStartUs: number | null = null;
  private static readonly VP8_FOURCC = SHARED_VP8_FOURCC;
  private static readonly VP8X_FOURCC = VP8X_FOURCC;
  private static readonly ANIM_MAGIC = 0x414e494d;
  private static readonly ANMF_MAGIC = 0x414e4d46;
  public static readonly RIFF_MAGIC = 0x52494646;
  public static readonly WEBP_MAGIC = 0x57454250;

  private static readonly VP8X_OVERHEAD = 18; // FourCC(4) + size(4) + flags(1) + reserved(3) + canvas(6)
  private static readonly ANIM_OVERHEAD = 6; // bg_color(4) + loop_count(2)
  private static readonly ANMF_HEADER = 24; // FourCC(4)+size(4)+x(3)+y(3)+w(3)+h(3)+dur(3)+flags(1)
  private static readonly VP8_CHUNK_OVERHEAD = 8; // FourCC(4) + size(4)

  private readonly width: number;
  private readonly height: number;
  private frameCount = 0;
  private emittedMs = 0;
  private totalFrameBytes = 0; // Sum of all frame bitstream bytes (for capacity planning)
  // Only locally allocated headers and frame chunks enter this collection.
  // Borrowed codec views retain their broader backing type at the input boundary.
  private chunks: Uint8Array<ArrayBuffer>[] = [];
  private currentOffset = 0;
  private headerWritten = false;
  private iccProfile: Uint8Array | null | undefined;
  private readonly limits: OutputLimits;
  private readonly profileOperation: ProfileOperationRecorder | undefined;
  private readonly playCount: number;

  /** Pre-computed header size: RIFF(12) + VP8X(18) + ANIM(6+8) = 44 bytes */
  private static readonly HEADER_SIZE =
    12 + StreamingWebpMuxer.VP8X_OVERHEAD + 8 + StreamingWebpMuxer.ANIM_OVERHEAD;

  private headerSize(profile = this.iccProfile): number {
    return (
      StreamingWebpMuxer.HEADER_SIZE + (profile ? 8 + profile.length + (profile.length & 1) : 0)
    );
  }

  private checkProfile(profile: Uint8Array | null): void {
    if (profile && (profile.length === 0 || profile.length > 0xffffffff))
      throw new Error('Invalid WebP ICC profile');
    if (this.iccProfile === undefined) return;
    const previous = this.iccProfile;
    if (previous === null && profile === null) return;
    if (!previous || !profile || !bytesEqual(previous, profile))
      throw new Error('WebP frames have inconsistent ICC profiles');
  }

  private retainProfile(profile: Uint8Array | null): void {
    if (this.iccProfile === undefined) this.iccProfile = profile ? new Uint8Array(profile) : null;
  }

  constructor(
    width: number,
    height: number,
    limits?: OutputLimitOverrides,
    profileOperation?: ProfileOperationRecorder,
    playCount = 0
  ) {
    this.playCount = resolvePlayCount(playCount);
    if (
      !Number.isInteger(width) ||
      width < 1 ||
      width > 0x1000000 ||
      !Number.isInteger(height) ||
      height < 1 ||
      height > 0x1000000
    ) {
      throw new RangeError('Invalid WebP canvas dimensions');
    }
    this.width = width;
    this.height = height;
    this.limits = resolveOutputLimits('webp', limits);
    this.profileOperation = profileOperation;
  }

  /** Total retained payload bytes, including the one pending presentation frame. */
  get frameBytes(): number {
    return (
      this.totalFrameBytes +
      (this.pending ? this.pending.bitstream.length + (this.pending.bitstream.length & 1) : 0)
    );
  }

  /** Owned container chunks, pending copy, and the separately retained ICC copy. */
  get retainedBytes(): number {
    return (
      this.currentOffset +
      (this.pending?.bitstream.byteLength ?? 0) +
      (this.iccProfile?.byteLength ?? 0)
    );
  }

  /** Bytes already owned while a replacement frame copy is being made.
   * The caller charges the replacement copy separately before this operation. */
  retainedBeforePresentationCopy(startUs: number): number {
    const previous = this.pending;
    if (!previous) return this.retainedBytes;
    const durationMs = Math.round(startUs / 1000) - Math.round(previous.startUs / 1000);
    const emittedBytes =
      durationMs >= StreamingWebpMuxer.MIN_PRESENTATION_HOLD_MS
        ? (this.headerWritten ? 0 : this.headerSize()) +
          Math.ceil(durationMs / 0xffffff) *
            (StreamingWebpMuxer.ANMF_HEADER +
              StreamingWebpMuxer.VP8_CHUNK_OVERHEAD +
              previous.bitstream.byteLength +
              (previous.bitstream.byteLength & 1))
        : 0;
    return this.retainedBytes + emittedBytes;
  }

  /** Upper bound while the final pending frame is expanded into ANMF chunks. */
  retainedBeforeFinishPresentation(endUs: number): number {
    const pending = this.pending;
    if (!pending) return this.retainedBytes;
    const durationMs = Math.round(endUs / 1000) - Math.round(pending.startUs / 1000);
    if (durationMs === 0 && this.frameCount > 0) return this.retainedBytes;
    const count = Math.ceil(
      Math.max(StreamingWebpMuxer.MIN_PRESENTATION_HOLD_MS, durationMs) / 0xffffff
    );
    const chunkBytes =
      StreamingWebpMuxer.ANMF_HEADER +
      StreamingWebpMuxer.VP8_CHUNK_OVERHEAD +
      pending.bitstream.byteLength +
      (pending.bitstream.byteLength & 1);
    return this.retainedBytes + (this.headerWritten ? 0 : this.headerSize()) + count * chunkBytes;
  }

  projectsOverBudget(clipMs: number): boolean {
    return projectsOverOutputBudget(
      this.currentOffset,
      this.frameCount,
      this.emittedMs,
      clipMs,
      this.limits.maxOutputBytes
    );
  }

  /** Number of frames added so far. */
  get frames(): number {
    return this.frameCount;
  }

  private reservePending(
    bitstream: Uint8Array,
    previousBytes: number,
    profile: Uint8Array | null
  ): void {
    const size =
      this.currentOffset +
      (this.headerWritten ? 0 : this.headerSize(profile)) +
      StreamingWebpMuxer.ANMF_HEADER +
      StreamingWebpMuxer.VP8_CHUNK_OVERHEAD +
      bitstream.length +
      (bitstream.length & 1) +
      (profile?.length ?? 0); // Retained profile in addition to its output chunk.
    // The previous compressed view can remain live while its replacement is copied.
    const copyPeakBytes =
      this.currentOffset + previousBytes + bitstream.length + (profile?.length ?? 0);
    if (
      !Number.isSafeInteger(size) ||
      !Number.isSafeInteger(copyPeakBytes) ||
      Math.max(size, copyPeakBytes) > this.limits.maxOutputBytes
    ) {
      throw new OutputLimitError('webp', 'byte', this.limits.maxOutputBytes);
    }
  }

  /** Copy the borrowed codec view now (or adopt an owned full ArrayBuffer); finalize its hold at the next source PTS. */
  addPresentationFrame(
    bitstream: Uint8Array,
    timing: PresentationInterval,
    iccProfile: Uint8Array | null = null,
    takeOwnership = false
  ): void {
    const owned = (): Uint8Array<ArrayBuffer> =>
      takeOwnership &&
      bitstream.buffer instanceof ArrayBuffer &&
      bitstream.byteOffset === 0 &&
      bitstream.byteLength === bitstream.buffer.byteLength
        ? (bitstream as Uint8Array<ArrayBuffer>)
        : new Uint8Array(bitstream);
    if (
      !Number.isSafeInteger(timing.startUs) ||
      timing.startUs < 0 ||
      !Number.isSafeInteger(timing.endUs) ||
      timing.endUs <= timing.startUs
    ) {
      throw new RangeError('Invalid WebP presentation interval');
    }
    validateVp8Frame(bitstream, this.width, this.height);
    this.checkProfile(iccProfile);
    if (this.lastPresentationStartUs !== null && timing.startUs <= this.lastPresentationStartUs) {
      throw new RangeError('WebP presentations are out of order');
    }
    this.lastPresentationStartUs = timing.startUs;
    const previous = this.pending;
    if (previous) {
      if (timing.startUs <= previous.startUs)
        throw new RangeError('WebP presentations are out of order');
      // Exact compressed-frame equality is safe only after validating codec and canvas size.
      if (bytesEqual(bitstream, previous.bitstream)) return;
      const durationMs = Math.round(timing.startUs / 1000) - Math.round(previous.startUs / 1000);
      if (durationMs < StreamingWebpMuxer.MIN_PRESENTATION_HOLD_MS) {
        // Collapse a too-short earlier scene into the newer scene, keeping the
        // absolute boundary and the latest (including terminal) source image.
        this.reservePending(bitstream, previous.bitstream.length, iccProfile);
        this.pending = { bitstream: owned(), startUs: previous.startUs };
        return;
      }
      this.emitPending(durationMs);
    }
    this.reservePending(bitstream, previous?.bitstream.length ?? 0, iccProfile);
    this.retainProfile(iccProfile);
    this.pending = { bitstream: owned(), startUs: timing.startUs };
  }

  /** Round absolute boundaries once, rather than rounding each source duration. */
  finishPresentation(endUs: number): void {
    if (!this.pending) return;
    if (!Number.isSafeInteger(endUs) || endUs <= this.pending.startUs) {
      throw new RangeError('Invalid WebP presentation endpoint');
    }
    const durationMs = Math.round(endUs / 1000) - Math.round(this.pending.startUs / 1000);
    if (durationMs === 0 && this.frameCount > 0) {
      this.pending = null;
      return;
    }
    // Keep a distinct final scene. Only this endpoint can extend (by at most
    // 10ms); cumulative rounding and coalescing prevent per-frame drift.
    this.emitPending(Math.max(StreamingWebpMuxer.MIN_PRESENTATION_HOLD_MS, durationMs));
  }

  private emitPending(durationMs: number): void {
    const pending = this.pending;
    if (!pending) return;
    const count = Math.ceil(durationMs / 0xffffff);
    if (this.frameCount + count > this.limits.maxFrames) {
      throw new OutputLimitError('webp', 'frame', this.limits.maxFrames);
    }
    const frameSize =
      StreamingWebpMuxer.ANMF_HEADER +
      StreamingWebpMuxer.VP8_CHUNK_OVERHEAD +
      pending.bitstream.length +
      (pending.bitstream.length & 1);
    const nextSize =
      this.currentOffset +
      (this.headerWritten ? 0 : this.headerSize()) +
      count * frameSize +
      (this.iccProfile?.length ?? 0);
    if (!Number.isSafeInteger(nextSize) || nextSize > this.limits.maxOutputBytes) {
      throw new OutputLimitError('webp', 'byte', this.limits.maxOutputBytes);
    }
    this.pending = null;
    try {
      let remaining = durationMs;
      while (remaining > 0) {
        // A 24-bit continuation must not introduce another viewer-normalized
        // short hold. Borrow from its preceding chunk without moving the end.
        const hold =
          remaining > 0xffffff && remaining < 0xffffff + StreamingWebpMuxer.MIN_PRESENTATION_HOLD_MS
            ? remaining - StreamingWebpMuxer.MIN_PRESENTATION_HOLD_MS
            : Math.min(remaining, 0xffffff);
        this.appendFrameChunk(pending.bitstream, hold);
        remaining -= hold;
      }
    } catch (error) {
      this.pending = pending;
      throw error;
    }
  }

  /**
   * Write the RIFF + VP8X + ANIM header.
   * Called lazily before the first ANMF chunk.
   */
  private writeHeader(): void {
    if (this.headerWritten) return;
    this.headerWritten = true;

    const header = new Uint8Array(this.headerSize());
    const view = new DataView(header.buffer);
    let off = 0;

    // RIFF header — placeholder size (will be patched in finish())
    view.setUint32(off, StreamingWebpMuxer.RIFF_MAGIC, false);
    off += 4;
    view.setUint32(off, 0, true); // file size placeholder
    off += 4;
    view.setUint32(off, StreamingWebpMuxer.WEBP_MAGIC, false);
    off += 4;

    // VP8X chunk
    view.setUint32(off, StreamingWebpMuxer.VP8X_FOURCC, false);
    off += 4;
    view.setUint32(off, StreamingWebpMuxer.VP8X_OVERHEAD - 8, true);
    off += 4;
    header[off++] = 0x02 | (this.iccProfile ? 0x20 : 0); // Animation and ICC flags
    header[off++] = 0x00;
    header[off++] = 0x00;
    header[off++] = 0x00;
    off = StreamingWebpMuxer.writeUint24(header, off, this.width - 1);
    off = StreamingWebpMuxer.writeUint24(header, off, this.height - 1);

    if (this.iccProfile) {
      view.setUint32(off, 0x49434350, false); // ICCP
      off += 4;
      view.setUint32(off, this.iccProfile.length, true);
      off += 4;
      header.set(this.iccProfile, off);
      off += this.iccProfile.length + (this.iccProfile.length & 1);
    }

    // ANIM chunk
    view.setUint32(off, StreamingWebpMuxer.ANIM_MAGIC, false);
    off += 4;
    view.setUint32(off, StreamingWebpMuxer.ANIM_OVERHEAD, true);
    off += 4;
    view.setUint32(off, 0, true); // background color
    off += 4;
    view.setUint16(off, this.playCount, true); // total plays; zero means forever
    off += 2;

    this.chunks.push(header);
    this.currentOffset += header.length;
  }

  /** Write one hold after emitPending checks the full set of continuations. */
  private appendFrameChunk(bitstream: Uint8Array<ArrayBuffer>, durationMs: number): void {
    const muxStart = this.profileOperation ? performance.now() : null;
    // RIFF spec requires all chunks to be even-length. When the VP8
    // bitstream is odd-length, a 0x00 pad byte must follow the data.
    const needsPadding = (bitstream.length & 1) === 1;
    const paddedBitstreamLen = bitstream.length + (needsPadding ? 1 : 0);
    const frameDataSize = StreamingWebpMuxer.VP8_CHUNK_OVERHEAD + paddedBitstreamLen;
    const anmfChunkData = StreamingWebpMuxer.ANMF_HEADER - 8 + frameDataSize;
    const anmfTotalSize = 8 + anmfChunkData; // ANMF FourCC + size + data

    this.writeHeader();

    // Reuse the owned bitstream buffer without copying it; allocate only the 32-byte header.
    const header = new Uint8Array(
      StreamingWebpMuxer.ANMF_HEADER + StreamingWebpMuxer.VP8_CHUNK_OVERHEAD
    );
    const view = new DataView(header.buffer);
    let off = 0;

    // ANMF header
    view.setUint32(off, StreamingWebpMuxer.ANMF_MAGIC, false);
    off += 4;
    view.setUint32(off, anmfChunkData, true);
    off += 4;

    // Frame X, Y (always 0)
    off = StreamingWebpMuxer.writeUint24(header, off, 0);
    off = StreamingWebpMuxer.writeUint24(header, off, 0);

    // Frame Width, Height (value - 1 per WebP spec; minimum 1px → value 0)
    // Clamp to ≥1 before subtracting 1 to prevent underflow for 0-dimension edge case.
    off = StreamingWebpMuxer.writeUint24(header, off, Math.max(0, this.width - 1));
    off = StreamingWebpMuxer.writeUint24(header, off, Math.max(0, this.height - 1));

    // Completed presentation holds are split before the 24-bit duration limit.
    off = StreamingWebpMuxer.writeUint24(header, off, durationMs);

    // Frame Flags
    header[off++] = 0x00;

    // VP8 sub-chunk header (FourCC + size; RIFF sizes exclude alignment padding)
    view.setUint32(off, StreamingWebpMuxer.VP8_FOURCC, false);
    off += 4;
    view.setUint32(off, bitstream.length, true);

    this.chunks.push(header, bitstream);
    if (needsPadding) {
      this.chunks.push(ZERO_PAD_BYTE);
    }
    this.currentOffset += anmfTotalSize;
    this.totalFrameBytes += paddedBitstreamLen;
    this.frameCount++;
    this.emittedMs += durationMs;
    if (muxStart !== null) this.profileOperation?.('webpMuxing', performance.now() - muxStart);
  }

  /**
   * Finalize the container as an immutable WebP result.
   * The caller can publish this Blob or materialize exact bytes with finish().
   */
  finishBlob(signal?: AbortSignal): Blob {
    if (this.pending) throw new Error('WebP presentation has no endpoint');
    if (this.frameCount === 0) {
      throw new Error('No frames added to muxer');
    }
    if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');

    // Calculate total size: RIFF header (8) + payload
    const riffSize = this.currentOffset - 8;

    // Patch RIFF size in the first chunk (offset 4)
    const header = this.chunks[0]!;
    const view = new DataView(header.buffer, header.byteOffset, header.length);
    view.setUint32(4, riffSize, true);

    // Concatenate the owned chunks without assuming a browser-specific copy strategy.
    const finalizeStart = this.profileOperation ? performance.now() : null;
    const blob = new Blob(this.chunks, { type: 'image/webp' });
    // The Blob owns its bytes now. Drop the muxer's references before publication.
    this.chunks.length = 0;
    if (finalizeStart !== null)
      this.profileOperation?.('muxFinalization', performance.now() - finalizeStart);
    return blob;
  }

  async finish(signal?: AbortSignal): Promise<Uint8Array> {
    const blob = this.finishBlob(signal);
    const copyStart = this.profileOperation ? performance.now() : null;
    const output = new Uint8Array(await blob.arrayBuffer());
    if (copyStart !== null) this.profileOperation?.('outputCopy', performance.now() - copyStart);
    if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');

    return output;
  }

  private static writeUint24(output: Uint8Array, offset: number, value: number): number {
    let o = offset;
    output[o++] = value & 0xff;
    output[o++] = (value >> 8) & 0xff;
    output[o++] = (value >> 16) & 0xff;
    return o;
  }
}
