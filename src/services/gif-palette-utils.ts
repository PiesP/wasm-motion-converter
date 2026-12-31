// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

export function packedGifColor(color: number[]): number {
  return ((color[0]! & 255) << 16) | ((color[1]! & 255) << 8) | (color[2]! & 255);
}

export function gifColorDepth(colorCount: number): number {
  return Math.max(2, Math.ceil(Math.log2(Math.max(2, colorCount))));
}

/** Preserve each expanded RGB pixel while dropping unused and duplicate entries. */
export function compactIndexedPalette(
  index: Uint8Array,
  palette: number[][]
): {
  palette: number[][];
  colorHash: number;
} {
  if (palette.length < 1 || palette.length > 256) {
    throw new RangeError('GIF palette must contain between 1 and 256 colors');
  }
  const oldToNew = new Int16Array(palette.length);
  oldToNew.fill(-1);
  const colorToNew = new Map<number, number>();
  const compact: number[][] = [];
  let colorHash = 0x811c9dc5;
  for (let pixel = 0; pixel < index.length; pixel++) {
    const oldIndex = index[pixel]!;
    const color = palette[oldIndex];
    if (!color || color.length < 3) throw new RangeError('GIF palette index is invalid');
    const packed = packedGifColor(color);
    let newIndex = oldToNew[oldIndex]!;
    if (newIndex < 0) {
      newIndex = colorToNew.get(packed) ?? -1;
      if (newIndex < 0) {
        newIndex = compact.length;
        compact.push(color);
        colorToNew.set(packed, newIndex);
      }
      oldToNew[oldIndex] = newIndex;
    }
    index[pixel] = newIndex;
    colorHash = Math.imul(colorHash ^ packed, 0x01000193);
  }
  return { palette: compact, colorHash };
}

/** A hash only filters candidates; every expanded RGB pixel is proven equal. */
export function sameExpandedGifPixels(
  firstIndex: Uint8Array,
  firstPalette: number[][],
  firstHash: number,
  nextIndex: Uint8Array,
  nextPalette: number[][],
  nextHash: number
): boolean {
  if (firstHash !== nextHash || firstIndex.length !== nextIndex.length) return false;
  for (let pixel = 0; pixel < firstIndex.length; pixel++) {
    if (
      packedGifColor(firstPalette[firstIndex[pixel]!]!) !==
      packedGifColor(nextPalette[nextIndex[pixel]!]!)
    ) {
      return false;
    }
  }
  return true;
}

/** Reuse the first emitted frame's global table only at the same LZW depth. */
export function remapToGifGlobalPalette(
  index: Uint8Array,
  palette: number[][],
  globalPalette: number[][]
): boolean {
  if (gifColorDepth(globalPalette.length) !== gifColorDepth(palette.length)) return false;
  const remap = new Uint8Array(palette.length);
  for (let local = 0; local < palette.length; local++) {
    const color = packedGifColor(palette[local]!);
    const global = globalPalette.findIndex((entry) => packedGifColor(entry) === color);
    if (global < 0) return false;
    remap[local] = global;
  }
  for (let pixel = 0; pixel < index.length; pixel++) index[pixel] = remap[index[pixel]!]!;
  return true;
}
