// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { ConversionMemoryLimitError } from './conversion-memory-limit-error';

const PAGE_BYTES = 65_536;
const PRIMARY_RGBA_BYTES = 720 * 720 * 4;
const MAX_INITIAL_LINEAR_BYTES = 8 * 1024 * 1024;
const PRIMARY_LINEAR_LIMIT_BYTES = 12 * 1024 * 1024;

interface QuantizerExports {
  memory: WebAssembly.Memory;
  abi_version(): number;
  input_ptr(): number;
  reserve_input(length: number): number;
  prepare_rgba(length: number, width: number, height: number, strength: number): number;
  prepare_bgrx?(length: number, width: number, height: number, strength: number): number;
  prepare_scaled_rotated?(
    srcOffset: number,
    srcW: number,
    srcH: number,
    dstW: number,
    dstH: number,
    rotation: number,
    swapRb: number,
    strength: number
  ): number;
  palette_ptr(): number;
  quantize(length: number, colors: number): number;
  indices_ptr(): number;
  map_palette(length: number, colors: number): number;
  lzw_bound(pixels: number): number;
  lzw_output_ptr(): number;
  lzw_encode(pixels: number, depth: number, capacity: number): number;
  retained_layout_end(length: number): number;
  enable_retained(length: number): number;
  map_retained(length: number, colors: number): number;
  promote_retained(handle: number): number;
  retained_result_ptr(): number;
  release_retained(handle: number): number;
  retained_palette_len(handle: number): number;
  retained_palette_ptr(handle: number): number;
  retained_hash(handle: number): number;
  same_retained_pixels(first: number, second: number): number;
  capture_global_palette(handle: number): number;
  remap_retained_global(handle: number): number;
  lzw_encode_retained(handle: number, depth: number, capacity: number): number;
  set_global_palette?(len: number): number;
  map_compact_and_remap_in_place?(length: number, colors: number): number;
  worker_hash?(): number;
  worker_used_global?(): number;
}

export class GifScalarLoadError extends Error {}
export class GifScalarAbiError extends Error {}
export class GifScalarMemoryError extends Error {}
export class GifScalarResultError extends Error {}

function roundPage(bytes: number): number {
  return Math.ceil(bytes / PAGE_BYTES) * PAGE_BYTES;
}

function validOffset(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= 0xffff_ffff;
}

function throwStatus(status: number, stage: string): never {
  if (status === -1) throw new GifScalarAbiError(`GIF scalar WASM ${stage} rejected its input`);
  if (status === -2) throw new GifScalarMemoryError(`GIF scalar WASM ${stage} exceeded memory`);
  throw new GifScalarResultError(`GIF scalar WASM ${stage} failed (${status})`);
}

export interface GifScalarQuantizer {
  (rgba: Uint8Array, colors: number): number[][];
  /** The returned prepared view belongs to this retained conversion until mapping. */
  prepareNative?(
    frame: Pick<VideoFrame, 'allocationSize' | 'copyTo' | 'displayWidth' | 'displayHeight'>,
    width: number,
    height: number,
    strength: number,
    allowNonRetained?: boolean
  ): Promise<Uint8Array | null>;
  /** Native VideoFrame copyTo + WASM SIMD downscale and/or 90/180/270 rotation. */
  prepareNativeTransform?(
    frame: Pick<VideoFrame, 'allocationSize' | 'copyTo' | 'displayWidth' | 'displayHeight'>,
    width: number,
    height: number,
    rotation: 0 | 90 | 180 | 270,
    strength: number,
    allowNonRetained?: boolean
  ): Promise<Uint8Array | null>;
  prepare(rgba: Uint8Array, width: number, height: number, strength: number): void;
  quantizePrepared(colors: number): number[][];
  quantizePreparedRetained(colors: number): number;
  enableRetained(pixelCount: number): boolean;
  mapRetained(rgba: Uint8Array, colors: number): number;
  promoteRetained(handle: number): number;
  releaseRetained(handle: number): void;
  retainedPalette(handle: number): Uint8Array;
  retainedPaletteLength(handle: number): number;
  sameRetainedPixels(first: number, second: number): boolean;
  captureGlobalPalette(handle: number): void;
  remapRetainedGlobal(handle: number): boolean;
  compressRetained(handle: number, depth: number): Uint8Array;
  mapPalette(rgba: Uint8Array, palette: number[][]): Uint8Array;
  /** Borrowed view: consumed before the next module operation. */
  compress(indices: Uint8Array, depth: number): Uint8Array;
  /** Optional additive ABI3 worker fast path: map, compact, remap, and LZW fully in WASM. */
  setWorkerGlobalPalette?(palette: number[][] | null): void;
  encodeWorkerPrepared?(
    maxColors: number,
    globalPaletteLength: number
  ): {
    indexed: Uint8Array;
    palette: number[][];
    colorHash: number;
    compressed: Uint8Array;
    depth: number;
    useGlobalPalette: boolean;
  } | null;
}

async function fetchGifScalarWasm(signal?: AbortSignal): Promise<Response> {
  const assetUrl = new URL('./gif-scalar-quantizer.wasm', import.meta.url);
  let response: Response;
  try {
    response = await fetch(assetUrl.href, signal ? { signal } : {});
  } catch (error) {
    if (signal?.aborted) throw new DOMException('Conversion cancelled', 'AbortError');
    throw new GifScalarLoadError('GIF scalar WASM fetch failed', { cause: error });
  }
  if (
    !response.ok ||
    response.redirected ||
    response.type === 'opaque' ||
    response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/wasm'
  ) {
    throw new GifScalarLoadError('GIF scalar WASM asset response is invalid');
  }
  return response;
}

const resolvedModuleCache = new WeakMap<typeof fetch, WebAssembly.Module>();

/** Compile without allocating linear memory so loading can overlap demuxing. */
export function compileGifScalarModule(signal?: AbortSignal): Promise<WebAssembly.Module> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException('Conversion cancelled', 'AbortError'));
  }
  const fetchImpl = globalThis.fetch;
  if (typeof fetchImpl === 'function') {
    const cached = resolvedModuleCache.get(fetchImpl);
    if (cached) return Promise.resolve(cached);
  }
  return (async () => {
    const response = await fetchGifScalarWasm(signal);
    let module: WebAssembly.Module;
    try {
      module = await WebAssembly.compileStreaming(response);
    } catch (error) {
      if (signal?.aborted) throw new DOMException('Conversion cancelled', 'AbortError');
      throw new GifScalarLoadError('GIF scalar WASM compilation failed', { cause: error });
    }
    if (signal?.aborted) throw new DOMException('Conversion cancelled', 'AbortError');
    if (typeof fetchImpl === 'function') {
      resolvedModuleCache.set(fetchImpl, module);
    }
    return module;
  })();
}

/** One module instance belongs to one encodeGif call on either existing route. */
export async function createGifScalarQuantizer(
  assertCapacity: (oldBytes: number, newBytes: number) => void,
  setCapacity: (bytes: number) => void,
  signal?: AbortSignal,
  recordNativeReadback?: (milliseconds: number, format: 'BGRA' | 'BGRX' | 'RGBX') => void,
  precompiledModule?: Promise<WebAssembly.Module>
): Promise<GifScalarQuantizer> {
  // Instantiate may allocate its initial memory before its exports are visible.
  assertCapacity(0, MAX_INITIAL_LINEAR_BYTES);
  let instance: WebAssembly.Instance;
  if (precompiledModule) {
    const module = await precompiledModule;
    if (signal?.aborted) throw new DOMException('Conversion cancelled', 'AbortError');
    try {
      instance = await WebAssembly.instantiate(module, {});
    } catch (error) {
      throw new GifScalarLoadError('GIF scalar WASM instantiation failed', { cause: error });
    }
  } else {
    const response = await fetchGifScalarWasm(signal);
    try {
      ({ instance } = await WebAssembly.instantiateStreaming(response, {}));
    } catch (error) {
      throw new GifScalarLoadError('GIF scalar WASM instantiation failed', { cause: error });
    }
  }
  if (signal?.aborted) throw new DOMException('Conversion cancelled', 'AbortError');
  const exports = instance.exports as unknown as Partial<QuantizerExports>;
  if (
    !(exports.memory instanceof WebAssembly.Memory) ||
    typeof exports.abi_version !== 'function' ||
    typeof exports.input_ptr !== 'function' ||
    typeof exports.reserve_input !== 'function' ||
    typeof exports.prepare_rgba !== 'function' ||
    typeof exports.palette_ptr !== 'function' ||
    typeof exports.quantize !== 'function' ||
    [
      'indices_ptr',
      'map_palette',
      'lzw_bound',
      'lzw_output_ptr',
      'lzw_encode',
      'retained_layout_end',
      'enable_retained',
      'map_retained',
      'promote_retained',
      'retained_result_ptr',
      'release_retained',
      'retained_palette_len',
      'retained_palette_ptr',
      'retained_hash',
      'same_retained_pixels',
      'capture_global_palette',
      'remap_retained_global',
      'lzw_encode_retained',
    ].some((name) => typeof instance.exports[name] !== 'function')
  ) {
    throw new GifScalarAbiError('GIF scalar WASM exports are invalid');
  }
  const wasm = exports as QuantizerExports;
  if (wasm.abi_version() !== 3) {
    throw new GifScalarAbiError('GIF scalar WASM ABI version is unsupported');
  }
  let capacity = wasm.memory.buffer.byteLength;
  if (capacity > MAX_INITIAL_LINEAR_BYTES) {
    throw new GifScalarMemoryError('GIF scalar WASM initial memory exceeds 8 MiB');
  }
  setCapacity(capacity);

  let lastInput: Uint8Array | null = null;
  let preparedInput: Uint8Array | null = null;
  let reservedLength = 0;
  let retainedEnabled = false;
  let retainedPixelCount = 0;
  let pendingInput = false;
  let nativeInputUnsupported = false;
  let nativeCopyFormat: 'BGRA' | 'BGRX' | 'RGBX' | null = null;
  const rememberUnsupportedNativeInput = (error: unknown): void => {
    if (
      error instanceof TypeError ||
      (error instanceof DOMException && error.name === 'NotSupportedError')
    )
      nativeInputUnsupported = true;
  };
  const isUnsupportedNativeFormatError = (error: unknown): boolean =>
    error instanceof TypeError ||
    (error instanceof DOMException && error.name === 'NotSupportedError');
  function assertInputAvailable() {
    if (pendingInput) throw new GifScalarAbiError('GIF input readback is pending');
  }
  const abort = (): void => {
    assertInputAvailable();
    if (signal?.aborted) throw new DOMException('Conversion cancelled', 'AbortError');
  };
  function admit(end: number, rgbaBytes: number): void {
    abort();
    const limit = roundPage(
      PRIMARY_LINEAR_LIMIT_BYTES + Math.max(0, rgbaBytes - PRIMARY_RGBA_BYTES)
    );
    const needed = roundPage(end);
    if (!validOffset(end) || needed > limit) {
      throw new GifScalarMemoryError('GIF scalar WASM frame exceeds its linear-memory budget');
    }
    const before = wasm.memory.buffer.byteLength;
    if (before !== capacity)
      throw new GifScalarMemoryError('GIF scalar WASM memory grew outside its guard');
    if (needed > before) {
      assertCapacity(before, needed);
      try {
        wasm.memory.grow((needed - before) / PAGE_BYTES);
      } catch (error) {
        throw new GifScalarMemoryError('GIF scalar WASM linear-memory growth failed', {
          cause: error,
        });
      }
      capacity = wasm.memory.buffer.byteLength;
      if (capacity !== needed)
        throw new GifScalarMemoryError('GIF scalar WASM grew beyond its admitted capacity');
      setCapacity(capacity);
    }
  }
  function checkedView(pointer: number, length: number): Uint8Array {
    if (
      !validOffset(pointer) ||
      !validOffset(length) ||
      !validOffset(pointer + length) ||
      pointer + length > capacity
    ) {
      throw new GifScalarAbiError('GIF scalar WASM output extent is invalid');
    }
    if (wasm.memory.buffer.byteLength !== capacity)
      throw new GifScalarMemoryError('GIF scalar WASM memory grew during processing');
    return new Uint8Array(wasm.memory.buffer, pointer, length);
  }
  function retainedHandle(status: number, stage: string): number {
    const record = checkedView(wasm.retained_result_ptr(), 8);
    const view = new DataView(record.buffer, record.byteOffset, record.byteLength);
    if (view.getInt32(0, true) !== status) {
      throw new GifScalarResultError(`GIF scalar WASM ${stage} status record is inconsistent`);
    }
    if (status !== 0) throwStatus(status, stage);
    const handle = view.getUint32(4, true);
    if (handle === 0 || handle > 0x7fff_ffff) {
      throw new GifScalarResultError(`GIF scalar WASM ${stage} handle is invalid`);
    }
    return handle;
  }
  const quantizer: GifScalarQuantizer = (rgba, colors) => {
    if (!(rgba instanceof Uint8Array)) {
      throw new GifScalarAbiError('GIF scalar WASM requires Uint8Array RGBA');
    }
    quantizer.prepare(rgba, rgba.byteLength / 4, 1, 0);
    return quantizer.quantizePrepared(colors);
  };
  quantizer.prepare = (rgba, width, height, strength) => {
    abort();
    lastInput = null;
    preparedInput = null;

    if (
      !(rgba instanceof Uint8Array) ||
      !(rgba.buffer instanceof ArrayBuffer) ||
      rgba.byteLength === 0 ||
      (rgba.byteLength & 3) !== 0 ||
      !Number.isSafeInteger(width) ||
      width < 1 ||
      !Number.isSafeInteger(height) ||
      height < 1 ||
      !Number.isInteger(strength) ||
      strength < 0 ||
      strength > 255 ||
      width * height * 4 !== rgba.byteLength ||
      rgba.buffer === wasm.memory.buffer
    ) {
      throw new GifScalarAbiError('GIF scalar WASM requires exact nonempty RGBA geometry');
    }
    reserveRgba(rgba.byteLength).set(rgba);
    finishInput(rgba, width, height, strength);
  };
  function reserveRgba(length: number): Uint8Array {
    const pointer = wasm.input_ptr();
    const end = pointer + length;
    if (!validOffset(pointer) || !validOffset(end) || pointer < wasm.palette_ptr() + 768) {
      throw new GifScalarAbiError('GIF scalar WASM input offset is invalid');
    }
    admit(end, length);
    const reserve = wasm.reserve_input(length);
    if (reserve !== 0) {
      throwStatus(reserve, 'input reservation');
    }
    return checkedView(pointer, length);
  }
  function finishInput(
    rgba: Uint8Array,
    width: number,
    height: number,
    strength: number,
    format: 'BGRA' | 'BGRX' | 'RGBX' = 'RGBX'
  ) {
    const prepared =
      format === 'BGRA' || format === 'BGRX'
        ? wasm.prepare_bgrx!(rgba.byteLength, width, height, strength)
        : wasm.prepare_rgba(rgba.byteLength, width, height, strength);
    if (prepared !== 0) throwStatus(prepared, 'RGBA preparation');
    if (wasm.memory.buffer.byteLength !== capacity) {
      throw new GifScalarMemoryError('GIF scalar WASM memory grew during RGBA preparation');
    }
    reservedLength = rgba.byteLength;
    preparedInput = rgba;
    abort();
  }
  function nativeCandidates(): ReadonlyArray<'BGRA' | 'BGRX' | 'RGBX'> {
    if (nativeCopyFormat !== null) return [nativeCopyFormat];
    return typeof wasm.prepare_bgrx === 'function' ? ['BGRA', 'BGRX', 'RGBX'] : ['RGBX'];
  }
  quantizer.prepareNative = async (frame, width, height, strength, allowNonRetained = false) => {
    abort();
    const length = width * height * 4;
    if (!Number.isInteger(strength) || strength < 0 || strength > 255)
      throw new GifScalarAbiError('Invalid GIF dither strength');
    if (
      nativeInputUnsupported ||
      (!retainedEnabled && !allowNonRetained) ||
      !Number.isSafeInteger(length) ||
      width !== frame.displayWidth ||
      height !== frame.displayHeight ||
      (retainedEnabled && retainedPixelCount !== width * height)
    )
      return null;
    const candidates = nativeCandidates();
    let unsupportedCount = 0;
    for (const format of candidates) {
      const opts: VideoFrameCopyToOptions = {
        format,
        rect: { x: 0, y: 0, width, height },
        layout: [{ offset: 0, stride: width * 4 }],
      };
      try {
        if (frame.allocationSize(opts) !== length) return null;
      } catch (error) {
        if (isUnsupportedNativeFormatError(error)) {
          unsupportedCount++;
          continue;
        }
        return null;
      }
      lastInput = null;
      preparedInput = null;
      const destination = reserveRgba(length);
      let copied: PlaneLayout[] | undefined;
      let copyError: unknown = null;
      pendingInput = true;
      const readStart = recordNativeReadback ? performance.now() : null;
      let readMilliseconds = 0;
      try {
        copied = await frame.copyTo(destination, opts);
        if (readStart !== null) readMilliseconds = Math.max(0, performance.now() - readStart);
      } catch (error) {
        copyError = error;
        copied = undefined;
      } finally {
        pendingInput = false;
      }
      abort();
      if (destination.buffer !== wasm.memory.buffer || wasm.memory.buffer.byteLength !== capacity)
        throw new GifScalarMemoryError('GIF input memory changed during frame readback');
      if (copyError !== null) {
        if (isUnsupportedNativeFormatError(copyError)) {
          unsupportedCount++;
          continue;
        }
        return null;
      }
      if (
        !copied ||
        copied.length !== 1 ||
        copied[0]?.offset !== 0 ||
        copied[0]?.stride !== width * 4
      )
        return null;
      nativeCopyFormat = format;
      recordNativeReadback?.(readMilliseconds, format);
      finishInput(destination, width, height, strength, format);
      return destination;
    }
    if (unsupportedCount === candidates.length) {
      rememberUnsupportedNativeInput(new TypeError('Native BGRA/BGRX/RGBX readback unsupported'));
    }
    return null;
  };
  quantizer.prepareNativeTransform = async (
    frame,
    width,
    height,
    rotation,
    strength,
    allowNonRetained = false
  ) => {
    abort();
    if (!Number.isInteger(strength) || strength < 0 || strength > 255)
      throw new GifScalarAbiError('Invalid GIF dither strength');
    if (rotation !== 0 && rotation !== 90 && rotation !== 180 && rotation !== 270)
      throw new GifScalarAbiError('Invalid GIF rotation');
    const srcW = frame.displayWidth;
    const srcH = frame.displayHeight;
    if (rotation === 0 && width === srcW && height === srcH) {
      return quantizer.prepareNative!(frame, width, height, strength, allowNonRetained);
    }
    if (
      typeof wasm.prepare_scaled_rotated !== 'function' ||
      nativeInputUnsupported ||
      (!retainedEnabled && !allowNonRetained) ||
      !Number.isSafeInteger(srcW) ||
      !Number.isSafeInteger(srcH) ||
      srcW < 1 ||
      srcH < 1 ||
      !Number.isSafeInteger(width) ||
      !Number.isSafeInteger(height) ||
      width < 1 ||
      height < 1 ||
      (retainedEnabled && retainedPixelCount !== width * height)
    )
      return null;
    const rotSrcW = rotation === 90 || rotation === 270 ? srcH : srcW;
    const rotSrcH = rotation === 90 || rotation === 270 ? srcW : srcH;
    if (width > rotSrcW || height > rotSrcH) return null;
    const srcLen = srcW * srcH * 4;
    const dstLen = width * height * 4;
    if (!Number.isSafeInteger(srcLen) || !Number.isSafeInteger(dstLen)) return null;

    const inputPointer = wasm.input_ptr();
    const inPlace = rotation === 0 && width <= srcW && height <= srcH;
    let srcOffset: number;
    let chargedBytes: number;
    if (inPlace) {
      srcOffset = inputPointer;
      chargedBytes = Math.max(srcLen, dstLen);
    } else {
      const baseEnd = retainedEnabled ? wasm.retained_layout_end(dstLen) : inputPointer + dstLen;
      if (!validOffset(baseEnd) || baseEnd <= inputPointer) return null;
      srcOffset = (baseEnd + 15) & ~15;
      chargedBytes = srcLen + dstLen;
    }
    const end = srcOffset + srcLen;
    if (!validOffset(srcOffset) || !validOffset(end)) return null;
    const limit = roundPage(
      PRIMARY_LINEAR_LIMIT_BYTES + Math.max(0, chargedBytes - PRIMARY_RGBA_BYTES)
    );
    if (roundPage(end) > limit) return null;

    const candidates = nativeCandidates();
    let unsupportedCount = 0;
    for (const format of candidates) {
      const opts: VideoFrameCopyToOptions = {
        format,
        rect: { x: 0, y: 0, width: srcW, height: srcH },
        layout: [{ offset: 0, stride: srcW * 4 }],
      };
      try {
        if (frame.allocationSize(opts) !== srcLen) return null;
      } catch (error) {
        if (isUnsupportedNativeFormatError(error)) {
          unsupportedCount++;
          continue;
        }
        return null;
      }
      lastInput = null;
      preparedInput = null;
      admit(end, chargedBytes);
      const reserve = wasm.reserve_input(dstLen);
      if (reserve !== 0) throwStatus(reserve, 'input reservation');
      const destination = checkedView(srcOffset, srcLen);
      let copied: PlaneLayout[] | undefined;
      let copyError: unknown = null;
      pendingInput = true;
      const readStart = recordNativeReadback ? performance.now() : null;
      let readMilliseconds = 0;
      try {
        copied = await frame.copyTo(destination, opts);
        if (readStart !== null) readMilliseconds = Math.max(0, performance.now() - readStart);
      } catch (error) {
        copyError = error;
        copied = undefined;
      } finally {
        pendingInput = false;
      }
      abort();
      if (destination.buffer !== wasm.memory.buffer || wasm.memory.buffer.byteLength !== capacity)
        throw new GifScalarMemoryError('GIF input memory changed during frame readback');
      if (copyError !== null) {
        if (isUnsupportedNativeFormatError(copyError)) {
          unsupportedCount++;
          continue;
        }
        return null;
      }
      if (
        !copied ||
        copied.length !== 1 ||
        copied[0]?.offset !== 0 ||
        copied[0]?.stride !== srcW * 4
      )
        return null;
      nativeCopyFormat = format;
      const swapRb = format === 'RGBX' ? 0 : 1;
      const status = wasm.prepare_scaled_rotated(
        srcOffset,
        srcW,
        srcH,
        width,
        height,
        rotation,
        swapRb,
        strength
      );
      if (status !== 0) throwStatus(status, 'scaled/rotated RGBA preparation');
      if (wasm.memory.buffer.byteLength !== capacity) {
        throw new GifScalarMemoryError('GIF scalar WASM memory grew during RGBA preparation');
      }
      reservedLength = dstLen;
      const out = checkedView(inputPointer, dstLen);
      preparedInput = out;
      recordNativeReadback?.(readMilliseconds, format);
      abort();
      return out;
    }
    if (unsupportedCount === candidates.length) {
      rememberUnsupportedNativeInput(new TypeError('Native BGRA/BGRX/RGBX readback unsupported'));
    }
    return null;
  };
  quantizer.quantizePrepared = (colors) => {
    abort();
    if (preparedInput === null || !Number.isInteger(colors) || colors < 1 || colors > 256) {
      throw new GifScalarAbiError('GIF scalar WASM requires prepared RGBA and 1–256 colors');
    }
    const rgba = preparedInput;
    preparedInput = null;
    const count = wasm.quantize(reservedLength, colors);
    if (count < 0) {
      throwStatus(count, 'quantization');
    }
    if (!Number.isInteger(count) || count < 1 || count > colors) {
      throw new GifScalarResultError('GIF scalar WASM palette count is invalid');
    }
    if (wasm.memory.buffer.byteLength !== capacity) {
      throw new GifScalarMemoryError('GIF scalar WASM memory grew during quantization');
    }
    const pointer = wasm.input_ptr();
    const palettePointer = wasm.palette_ptr();
    if (
      !validOffset(palettePointer) ||
      palettePointer + count * 3 > pointer ||
      palettePointer + count * 3 > capacity
    ) {
      throw new GifScalarResultError('GIF scalar WASM palette offset is invalid');
    }
    const bytes = new Uint8Array(wasm.memory.buffer, palettePointer, count * 3);
    const palette: number[][] = [];
    for (let index = 0; index < count; index++) {
      const offset = index * 3;
      palette.push([bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!]);
    }
    lastInput = rgba;
    abort();
    return palette;
  };
  quantizer.enableRetained = (pixelCount) => {
    abort();
    if (
      retainedEnabled ||
      reservedLength !== 0 ||
      !Number.isSafeInteger(pixelCount) ||
      pixelCount < 1 ||
      pixelCount > 0x3fff_ffff
    ) {
      throw new GifScalarAbiError('GIF scalar WASM retained geometry is invalid');
    }
    const length = pixelCount * 4;
    const end = wasm.retained_layout_end(length);
    const limit = roundPage(PRIMARY_LINEAR_LIMIT_BYTES + Math.max(0, length - PRIMARY_RGBA_BYTES));
    if (!validOffset(end) || end <= wasm.input_ptr()) {
      throw new GifScalarAbiError('GIF scalar WASM retained layout is invalid');
    }
    const needed = roundPage(end);
    if (needed > limit) return false;
    const before = wasm.memory.buffer.byteLength;
    if (before !== capacity)
      throw new GifScalarMemoryError('GIF scalar WASM memory grew outside its guard');
    if (needed > before) {
      try {
        assertCapacity(before, needed);
      } catch (error) {
        if (error instanceof ConversionMemoryLimitError) return false;
        throw error;
      }
      try {
        wasm.memory.grow((needed - before) / PAGE_BYTES);
      } catch (error) {
        throw new GifScalarMemoryError('GIF scalar WASM retained memory growth failed', {
          cause: error,
        });
      }
      capacity = wasm.memory.buffer.byteLength;
      if (capacity !== needed)
        throw new GifScalarMemoryError('GIF scalar WASM grew beyond its admitted capacity');
      setCapacity(capacity);
    }
    const status = wasm.enable_retained(length);
    if (status !== 0) throwStatus(status, 'retained admission');
    retainedEnabled = true;
    retainedPixelCount = pixelCount;
    return true;
  };
  quantizer.quantizePreparedRetained = (colors) => {
    abort();
    if (
      !retainedEnabled ||
      preparedInput === null ||
      !Number.isInteger(colors) ||
      colors < 1 ||
      colors > 256
    ) {
      throw new GifScalarAbiError(
        'GIF scalar WASM requires prepared retained RGBA and 1–256 colors'
      );
    }
    const rgba = preparedInput;
    preparedInput = null;
    const count = wasm.quantize(reservedLength, colors);
    if (count < 0) throwStatus(count, 'quantization');
    if (
      !Number.isInteger(count) ||
      count < 1 ||
      count > colors ||
      wasm.memory.buffer.byteLength !== capacity
    ) {
      throw new GifScalarResultError('GIF scalar WASM retained palette count is invalid');
    }
    lastInput = rgba;
    abort();
    return count;
  };
  quantizer.mapRetained = (rgba, colors) => {
    abort();
    if (
      !retainedEnabled ||
      lastInput !== rgba ||
      rgba.byteLength !== reservedLength ||
      !Number.isInteger(colors) ||
      colors < 1 ||
      colors > 256
    ) {
      throw new GifScalarAbiError(
        'GIF scalar WASM retained mapping requires its just-quantized RGBA'
      );
    }
    lastInput = null;
    const status = wasm.map_retained(reservedLength, colors);
    const handle = retainedHandle(status, 'retained mapping');
    abort();
    return handle;
  };
  quantizer.promoteRetained = (handle) => {
    abort();
    return retainedHandle(wasm.promote_retained(handle), 'retained promotion');
  };
  quantizer.releaseRetained = (handle) => {
    assertInputAvailable();
    const status = wasm.release_retained(handle);
    if (status !== 0) throwStatus(status, 'retained release');
  };
  quantizer.retainedPaletteLength = (handle) => {
    const length = wasm.retained_palette_len(handle);
    if (!Number.isInteger(length) || length < 1 || length > 256)
      throw new GifScalarAbiError('GIF scalar WASM retained palette length is invalid');
    return length;
  };
  quantizer.retainedPalette = (handle) => {
    const length = quantizer.retainedPaletteLength(handle);
    return checkedView(wasm.retained_palette_ptr(handle), length * 3).slice();
  };
  quantizer.sameRetainedPixels = (first, second) => {
    abort();
    const equal = wasm.same_retained_pixels(first, second);
    if (equal !== 0 && equal !== 1) throwStatus(equal, 'retained comparison');
    return equal === 1;
  };
  quantizer.captureGlobalPalette = (handle) => {
    const status = wasm.capture_global_palette(handle);
    if (status !== 0) throwStatus(status, 'global palette capture');
  };
  quantizer.remapRetainedGlobal = (handle) => {
    const status = wasm.remap_retained_global(handle);
    if (status !== 0 && status !== 1) throwStatus(status, 'global palette remap');
    return status === 1;
  };
  quantizer.compressRetained = (handle, depth) => {
    abort();
    if (!retainedEnabled || !Number.isInteger(depth) || depth < 2 || depth > 8) {
      throw new GifScalarAbiError('GIF scalar WASM retained compression input is invalid');
    }
    const bound = wasm.lzw_bound(retainedPixelCount);
    const pointer = wasm.lzw_output_ptr();
    if (
      !validOffset(bound) ||
      bound < 1 ||
      !validOffset(pointer) ||
      pointer !== wasm.input_ptr() + retainedPixelCount
    ) {
      throw new GifScalarAbiError('GIF scalar WASM retained compression extent is invalid');
    }
    admit(pointer + bound, reservedLength);
    const length = wasm.lzw_encode_retained(handle, depth, bound);
    if (length < 0) throwStatus(length, 'retained LZW compression');
    if (length < 1 || length > bound)
      throw new GifScalarResultError('GIF scalar WASM retained compression length is invalid');
    abort();
    return checkedView(pointer, length);
  };
  quantizer.mapPalette = (rgba, palette) => {
    abort();
    if (
      lastInput !== rgba ||
      rgba.byteLength !== reservedLength ||
      palette.length < 1 ||
      palette.length > 256
    ) {
      throw new GifScalarAbiError('GIF scalar WASM mapping requires its just-quantized RGBA');
    }
    const bytes = checkedView(wasm.palette_ptr(), palette.length * 3);
    for (let i = 0; i < palette.length; i++) {
      const color = palette[i]!;
      if (
        color.length !== 3 ||
        color.some((channel) => !Number.isInteger(channel) || channel < 0 || channel > 255)
      ) {
        throw new GifScalarAbiError('GIF scalar WASM palette is invalid');
      }
      bytes.set(color, i * 3);
    }
    lastInput = null;
    const count = wasm.map_palette(reservedLength, palette.length);
    if (count < 0) throwStatus(count, 'palette mapping');
    if (count !== reservedLength / 4)
      throw new GifScalarResultError('GIF scalar WASM index count is invalid');
    if (wasm.indices_ptr() !== wasm.input_ptr())
      throw new GifScalarAbiError('GIF scalar WASM index offset is invalid');
    const view = checkedView(wasm.indices_ptr(), count);
    if (palette.length < 256) {
      for (let i = 0; i < view.length; i++) {
        if (view[i]! >= palette.length) {
          throw new GifScalarResultError('GIF scalar WASM palette index is invalid');
        }
      }
    }
    abort();
    return view.slice();
  };
  quantizer.compress = (indices, depth) => {
    abort();
    if (
      !(indices instanceof Uint8Array) ||
      indices.length === 0 ||
      indices.length !== reservedLength / 4 ||
      !Number.isInteger(depth) ||
      depth < 2 ||
      depth > 8
    ) {
      throw new GifScalarAbiError('GIF scalar WASM compression input is invalid');
    }
    const bound = wasm.lzw_bound(indices.length);
    const pointer = wasm.lzw_output_ptr();
    if (
      !validOffset(bound) ||
      bound < 1 ||
      !validOffset(pointer) ||
      pointer !== wasm.indices_ptr() + indices.length
    ) {
      throw new GifScalarAbiError('GIF scalar WASM compression extent is invalid');
    }
    admit(pointer + bound, reservedLength);
    checkedView(wasm.indices_ptr(), indices.length).set(indices);
    lastInput = null;
    const length = wasm.lzw_encode(indices.length, depth, bound);
    if (length < 0) throwStatus(length, 'LZW compression');
    if (length < 1 || length > bound)
      throw new GifScalarResultError('GIF scalar WASM compression length is invalid');
    abort();
    return checkedView(pointer, length);
  };
  if (
    typeof wasm.set_global_palette === 'function' &&
    typeof wasm.map_compact_and_remap_in_place === 'function' &&
    typeof wasm.worker_hash === 'function' &&
    typeof wasm.worker_used_global === 'function'
  ) {
    const setGlobal = wasm.set_global_palette;
    const mapCompactRemap = wasm.map_compact_and_remap_in_place;
    const getWorkerHash = wasm.worker_hash;
    const getWorkerUsedGlobal = wasm.worker_used_global;
    quantizer.setWorkerGlobalPalette = (palette) => {
      abort();
      if (palette === null) {
        setGlobal(0);
        return;
      }
      const bytes = checkedView(wasm.palette_ptr(), palette.length * 3);
      for (let i = 0; i < palette.length; i++) {
        const c = palette[i]!;
        const off = i * 3;
        bytes[off] = c[0]!;
        bytes[off + 1] = c[1]!;
        bytes[off + 2] = c[2]!;
      }
      const status = setGlobal(palette.length);
      if (status !== 0) throwStatus(status, 'set_global_palette');
    };
    quantizer.encodeWorkerPrepared = (maxColors, globalPaletteLength) => {
      abort();
      if (preparedInput === null) return null;
      const count = wasm.quantize(reservedLength, maxColors);
      if (count < 0) throwStatus(count, 'quantization');
      if (!Number.isInteger(count) || count < 1 || count > maxColors) {
        throw new GifScalarResultError('GIF scalar WASM palette count is invalid');
      }
      preparedInput = null;
      lastInput = null;
      const compactLen = mapCompactRemap(reservedLength, count);
      if (compactLen < 0) throwStatus(compactLen, 'map_compact_and_remap_in_place');
      const paletteBytes = checkedView(wasm.palette_ptr(), compactLen * 3);
      const palette: number[][] = [];
      for (let i = 0; i < compactLen; i++) {
        const off = i * 3;
        palette.push([paletteBytes[off]!, paletteBytes[off + 1]!, paletteBytes[off + 2]!]);
      }
      const colorHash = getWorkerHash() >>> 0;
      const useGlobalPalette = getWorkerUsedGlobal() !== 0;
      const activeLen = useGlobalPalette ? globalPaletteLength : compactLen;
      const depth = Math.max(2, Math.ceil(Math.log2(Math.max(2, activeLen))));
      const pixels = reservedLength / 4;
      const bound = wasm.lzw_bound(pixels);
      const outputPtr = wasm.lzw_output_ptr();
      if (
        !validOffset(bound) ||
        bound < 1 ||
        !validOffset(outputPtr) ||
        outputPtr !== wasm.indices_ptr() + pixels
      ) {
        throw new GifScalarAbiError('GIF scalar WASM compression extent is invalid');
      }
      admit(outputPtr + bound, reservedLength);
      const length = wasm.lzw_encode(pixels, depth, bound);
      if (length < 0) throwStatus(length, 'LZW compression');
      if (length < 1 || length > bound) {
        throw new GifScalarResultError('GIF scalar WASM compression length is invalid');
      }
      const indexed = checkedView(wasm.indices_ptr(), pixels).slice();
      const compressed = checkedView(outputPtr, length).slice();
      abort();
      return { indexed, palette, colorHash, compressed, depth, useGlobalPalette };
    };
  }
  return quantizer;
}
