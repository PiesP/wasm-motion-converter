// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { MAX_FILE_SIZE, MAX_RANGE_INPUT_BYTES } from '@utils/constants';

import { readOwnedRange } from './owned-demux-source-reads';

export const RANGE_HEADER_BYTES = 16;
const FTYP = 0x66747970;

type RangeSource = {
  readonly size: number;
  slice(start: number, end: number): { arrayBuffer(): Promise<ArrayBuffer> };
};

export function ownedInputLimit(source: Blob | ArrayBuffer): number {
  return source instanceof Blob ? MAX_RANGE_INPUT_BYTES : MAX_FILE_SIZE;
}

// ABI4 snapshot header byte 12. The parser validates the complete container.
const MP4 = 1;
const EBML = 2;
export function rangeContainerTag(bytes: Uint8Array, sourceSize: number): 1 | 2 | null {
  if (bytes.byteLength < RANGE_HEADER_BYTES) return null;
  const prefix = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const length = prefix.getUint32(0);
  if (length === 0x1a45dfa3) {
    const first = bytes[4]!;
    if (!first) return null;
    const width = Math.clz32(first) - 23;
    let body = first & (0xff >> width);
    for (let i = 1; i < width; i++) body = body * 256 + bytes[4 + i]!;
    if (
      body < 7 ||
      body === 2 ** (7 * width) - 1 ||
      body > Math.min(sourceSize, 64 * 1024) - 4 - width
    )
      return null;
    return EBML;
  }
  return prefix.getUint32(4) === FTYP &&
    length >= RANGE_HEADER_BYTES &&
    length % 4 === 0 &&
    length <= sourceSize
    ? MP4
    : null;
}

export async function readRangeContainerPrefix(
  source: RangeSource,
  signal?: AbortSignal
): Promise<boolean> {
  if (source.size <= MAX_FILE_SIZE || source.size > MAX_RANGE_INPUT_BYTES) return false;
  try {
    const bytes = await readOwnedRange(source, 0, RANGE_HEADER_BYTES, signal);
    signal?.throwIfAborted();
    return rangeContainerTag(new Uint8Array(bytes), source.size) !== null;
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}
