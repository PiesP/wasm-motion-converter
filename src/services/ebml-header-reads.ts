// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import {
  type OwnedReadLease,
  readOwnedRange,
  readOwnedRangeWithLease,
  tryAcquireOwnedReadLease,
} from './owned-demux-source-reads';

const PREFIX = 128;
const PARALLEL = 6;
const MAX_PREFIXES = 64;
const CLUSTER = 0x1f43b675;

type Source = Pick<Blob, 'size'> & Parameters<typeof readOwnedRange>[0];
type Entry = {
  lease: OwnedReadLease;
  result: Promise<{ bytes: ArrayBuffer } | { error: unknown }>;
};

// Hints only. Predict consecutive, known-size clusters and ordinary blocks.
// The Rust parser still requests and validates each element in source order.
function extent(bytes: Uint8Array, at: number, limit: number) {
  const first = bytes[at];
  if (!first) return;
  const width = Math.clz32(first) - 23;
  if (width > 6 || at + width > bytes.length) return;
  let value = first & (255 >> width);
  for (let i = 1; i < width; i++) value = value * 256 + bytes[at + i]!;
  if (value === 2 ** (7 * width) - 1 || !value || at + width + value > limit) return;
  return { start: at + width, end: at + width + value };
}

/** Optional lookahead for file-backed EBML. Occupied slots own read credit
 * until the parser consumes them or the session releases the entire scan. */
export class EbmlHeaderReads {
  private readonly entries = new Map<number, Entry>();
  // Unissued hints own only offsets. Keep the nearest streams when a
  // cluster finishes before the parser has consumed its predecessors.
  private readonly pending = new Map<number, number | undefined>();
  private cursor = -1;
  private active = 0;
  private stopped = false;
  constructor(
    private readonly source: Source,
    private readonly charge: (length: number) => boolean,
    private readonly signal?: AbortSignal
  ) {}

  private suggest(at: number, clusterEnd?: number) {
    if (at <= this.cursor || at + PREFIX > this.source.size || this.entries.has(at)) return;
    this.pending.set(at, clusterEnd);
    if (this.pending.size > PARALLEL + 1) this.pending.delete(Math.max(...this.pending.keys()));
  }

  private drain() {
    while (
      !this.stopped &&
      !this.signal?.aborted &&
      this.active < PARALLEL &&
      this.entries.size < MAX_PREFIXES &&
      this.pending.size
    ) {
      const at = Math.min(...this.pending.keys());
      const clusterEnd = this.pending.get(at);
      const lease = tryAcquireOwnedReadLease(PREFIX);
      if (!lease) return;
      if (!this.charge(PREFIX)) {
        lease.release();
        return;
      }
      this.pending.delete(at);
      this.active++;
      const result = readOwnedRangeWithLease(this.source, at, at + PREFIX, lease, this.signal).then(
        (bytes) => {
          this.active--;
          if (!this.stopped && bytes.byteLength === PREFIX)
            this.predict(at, new Uint8Array(bytes), clusterEnd);
          this.drain();
          return { bytes };
        },
        (error: unknown) => {
          this.active--;
          this.drain();
          return { error };
        }
      );
      this.entries.set(at, { lease, result });
    }
  }

  private predict(at: number, bytes: Uint8Array, boundary?: number) {
    let clusterEnd = boundary;
    let cursor = 0;
    if (clusterEnd === undefined) {
      if (new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0) !== CLUSTER)
        return;
      const cluster = extent(bytes, 4, this.source.size - at);
      if (!cluster) return;
      clusterEnd = at + cluster.end;
      this.suggest(clusterEnd);
      cursor = cluster.start;
    }
    while (cursor < bytes.length) {
      const tag = bytes[cursor];
      if (tag !== 0xe7 && tag !== 0xbf && tag !== 0xa3) return;
      const element = extent(bytes, cursor + 1, clusterEnd - at);
      if (!element) return;
      if (tag === 0xa3) {
        const track = bytes[element.start];
        if (!track) return;
        const flags = bytes[element.start + (Math.clz32(track) - 23) + 2];
        if (flags === undefined || (flags & 6) !== 0) return;
      }
      cursor = element.end;
    }
    if (at + cursor < clusterEnd) this.suggest(at + cursor, clusterEnd);
  }

  async read(start: number, length: number): Promise<ArrayBuffer> {
    // Rust walks the EBML elements in source order. An exact read always
    // takes precedence over work still waiting for a slot.
    this.cursor = Math.max(this.cursor, start);
    for (const at of this.pending.keys()) if (at <= this.cursor) this.pending.delete(at);
    const entry = length === PREFIX ? this.entries.get(start) : undefined;
    if (entry) {
      try {
        const result = await entry.result;
        if ('error' in result) throw result.error;
        return result.bytes;
      } finally {
        this.entries.delete(start);
        entry.lease.release();
        this.drain();
      }
    }
    if (!this.charge(length)) throw new Error('Owned demux metadata read limit exceeded');
    const bytes = await readOwnedRange(this.source, start, start + length, this.signal);
    if (bytes.byteLength === PREFIX) this.predict(start, new Uint8Array(bytes));
    this.drain();
    return bytes;
  }

  release() {
    this.stopped = true;
    for (const { lease } of this.entries.values()) lease.release();
    this.entries.clear();
    this.pending.clear();
  }
}
