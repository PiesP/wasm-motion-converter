// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

// Optional acceleration only. Recognize a finite Segment with an initial
// SeekHead and a small Cues table. All offsets remain hints for exact reads.
const SEGMENT = 0x18538067;
const SEEK_HEAD = 0x114d9b74;
const CUES = 0x1c53bb6b;
const MAX_POINTS = 384;

type Element = { id: number; body: number; end: number };
type Locator = { segment: number; position: number; end: number };

function unsigned(data: Uint8Array, start: number, end: number) {
  let value = 0;
  for (let i = start; i < end; i++) value = value * 256 + data[i]!;
  return value;
}

function element(data: Uint8Array, at: number, limit: number): Element | undefined {
  const width = Math.clz32(data[at] ?? 0) - 23;
  const size = at + width;
  const count = Math.clz32(data[size] ?? 0) - 23;
  const body = size + count;
  if (width > 4 || count > 8 || body > data.length || body > limit) return;
  let length = data[size]! & (255 >> count);
  for (let i = size + 1; i < body; i++) length = length * 256 + data[i]!;
  if (length === 2 ** (7 * count) - 1 || length > limit - body) return;
  return { id: unsigned(data, at, size), body, end: body + length };
}

function child(data: Uint8Array, parent: Element, id: number) {
  let at = parent.body;
  for (let i = 0; i < 16 && at < parent.end; i++) {
    const field = element(data, at, parent.end);
    if (!field) return;
    if (field.id === id) return field;
    at = field.end;
  }
  return undefined;
}

function position(data: Uint8Array, parent: Element, id: number) {
  const field = child(data, parent, id);
  if (!field || field.end <= field.body || field.end - field.body > 5) return;
  return unsigned(data, field.body, field.end);
}

export function locateCues(head: Uint8Array, size: number): Locator | undefined {
  const ebml = element(head, 0, head.length);
  if (ebml?.id !== 0x1a45dfa3) return;
  const segment = element(head, ebml.end, size);
  if (segment?.id !== SEGMENT) return;
  const seek = element(head, segment.body, Math.min(head.length, segment.end));
  if (seek?.id !== SEEK_HEAD) return;
  let at = seek.body;
  for (let i = 0; i < 32 && at < seek.end; i++) {
    const entry = element(head, at, seek.end);
    if (!entry) return;
    if (entry.id === 0x4dbb && position(head, entry, 0x53ab) === CUES) {
      const offset = position(head, entry, 0x53ac);
      if (offset === undefined) return;
      const start = segment.body + offset;
      if (start < head.length || start + 6 > segment.end) return;
      return { segment: segment.body, position: start, end: segment.end };
    }
    at = entry.end;
  }
  return undefined;
}

export function clusterHints(data: Uint8Array, locator: Locator): number[] {
  const cues = element(data, 0, data.length);
  if (cues?.id !== CUES) return [];
  const starts: number[] = [];
  let at = cues.body;
  let previous = -1;
  for (let i = 0; at < cues.end; i++) {
    if (i >= MAX_POINTS) return [];
    const point = element(data, at, cues.end);
    if (!point) return [];
    at = point.end;
    if (point.id === 0xbf) continue;
    if (point.id !== 0xbb) return [];
    const track = child(data, point, 0xb7);
    if (!track) return [];
    const offset = position(data, track, 0xf1);
    if (offset === undefined) return [];
    const start = locator.segment + offset;
    if (start < previous || start >= locator.position) return [];
    if (start !== previous) starts.push(start);
    previous = start;
  }
  return starts;
}

// A CueClusterPosition can point into an opaque element. Only start a
// chain in the first window after proving a top-level Cluster boundary.
export function isHeadCluster(head: Uint8Array, locator: Locator, target: number) {
  let at = locator.segment;
  for (let i = 0; i < 64 && at <= target; i++) {
    const entry = element(head, at, locator.end);
    if (!entry) return false;
    if (at === target) return entry.id === 0x1f43b675;
    at = entry.end;
  }
  return false;
}
