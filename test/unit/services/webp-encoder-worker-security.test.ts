import { readFileSync } from 'node:fs';

import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

interface WorkerScopeStub {
  onmessage: ((event: MessageEvent) => Promise<void> | void) | null;
  postMessage: ReturnType<typeof vi.fn>;
}

describe('WebP encoder worker message security', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('ignores messages from an unexpected event source', async () => {
    const workerScope: WorkerScopeStub = {
      onmessage: null,
      postMessage: vi.fn(),
    };
    vi.stubGlobal('self', workerScope);

    await import('@services/webp-encoder-worker');

    const handleMessage = workerScope.onmessage;
    expect(handleMessage).not.toBeNull();
    if (!handleMessage) return;

    await handleMessage({
      data: {
        id: 1,
        rgbaData: new Uint8Array([0, 0, 0, 255]),
        width: 1,
        height: 1,
        quality: 0.8,
      },
      source: {},
    } as unknown as MessageEvent);

    expect(workerScope.postMessage).not.toHaveBeenCalled();
  });

  it('ignores non-object payloads without throwing or allocating a canvas', async () => {
    const workerScope: WorkerScopeStub = { onmessage: null, postMessage: vi.fn() };
    const OffscreenCanvasStub = vi.fn();
    vi.stubGlobal('self', workerScope);
    vi.stubGlobal('OffscreenCanvas', OffscreenCanvasStub);

    await import('@services/webp-encoder-worker');

    await expect(
      workerScope.onmessage?.({ data: null, source: null } as unknown as MessageEvent)
    ).resolves.toBeUndefined();
    expect(OffscreenCanvasStub).not.toHaveBeenCalled();
    expect(workerScope.postMessage).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: 'a truncated RGBA plane',
      request: {
        id: 11,
        rgbaData: new Uint8Array([0, 0, 0]),
        width: 2,
        height: 2,
        quality: 0.8,
      },
    },
    {
      name: 'dimensions above the per-frame memory budget',
      request: {
        id: 12,
        rgbaData: new Uint8Array([0, 0, 0, 255]),
        width: 100_000,
        height: 100_000,
        quality: 0.8,
      },
    },
    {
      name: 'an RGBA plane larger than its pooled allocation bucket',
      request: {
        id: 14,
        rgbaData: new Uint8Array(5),
        width: 1,
        height: 1,
        quality: 0.8,
      },
    },
    {
      name: 'an exact RGBA view backed by an oversized allocation',
      request: {
        id: 15,
        rgbaData: new Uint8Array(new ArrayBuffer(8), 0, 4),
        width: 1,
        height: 1,
        quality: 0.8,
      },
    },
    {
      name: 'a non-finite quality value',
      request: {
        id: 13,
        rgbaData: new Uint8Array([0, 0, 0, 255]),
        width: 1,
        height: 1,
        quality: Number.NaN,
      },
    },
  ])('rejects $name before allocating a canvas', async ({ request }) => {
    const workerScope: WorkerScopeStub = { onmessage: null, postMessage: vi.fn() };
    const OffscreenCanvasStub = vi.fn();
    vi.stubGlobal('self', workerScope);
    vi.stubGlobal('OffscreenCanvas', OffscreenCanvasStub);

    await import('@services/webp-encoder-worker');
    await workerScope.onmessage?.({ data: request, source: null } as unknown as MessageEvent);

    expect(OffscreenCanvasStub).not.toHaveBeenCalled();
    expect(workerScope.postMessage).toHaveBeenCalledWith({
      id: request.id,
      error: 'Invalid WebP encode request',
    });
  });

  it.each([false, true])('transfers one VP8 backing (ICC: %s)', async (icc) => {
    const bitstream = new Uint8Array([0x06, 0, 0, 0x9d, 0x01, 0x2a, 1, 0, 1, 0]);
    const vp8Offset = icc ? 42 : 12;
    const webp = new Uint8Array(vp8Offset + 8 + bitstream.length);
    webp.set([0x52, 0x49, 0x46, 0x46], 0);
    webp.set([0x57, 0x45, 0x42, 0x50], 8);
    const view = new DataView(webp.buffer);
    view.setUint32(4, webp.length - 8, true);
    if (icc) {
      webp.set([0x56, 0x50, 0x38, 0x58], 12); // VP8X, 1x1
      view.setUint32(16, 10, true);
      webp[20] = 0x20;
      webp.set([0x49, 0x43, 0x43, 0x50], 30); // ICCP
      view.setUint32(34, 3, true);
      webp.set([1, 2, 3], 38);
    }
    webp.set([0x56, 0x50, 0x38, 0x20], vp8Offset);
    view.setUint32(vp8Offset + 4, bitstream.length, true);
    webp.set(bitstream, vp8Offset + 8);

    const workerScope: WorkerScopeStub = { onmessage: null, postMessage: vi.fn() };
    const imageDataInputs: Array<{ data: Uint8ClampedArray; height: number; width: number }> = [];
    vi.stubGlobal('self', workerScope);
    vi.stubGlobal(
      'ImageData',
      class {
        constructor(data: Uint8ClampedArray, width: number, height: number) {
          imageDataInputs.push({ data, height, width });
        }
      }
    );
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        getContext(): { putImageData: ReturnType<typeof vi.fn> } {
          return { putImageData: vi.fn() };
        }

        async convertToBlob(): Promise<Blob> {
          return new Blob([webp], { type: 'image/webp' });
        }
      }
    );

    await import('@services/webp-encoder-worker');
    await workerScope.onmessage?.({
      data: {
        id: 7,
        rgbaData: new Uint8Array([0, 0, 0, 255]),
        width: 1,
        height: 1,
        quality: 0.75,
      },
      source: null,
    } as unknown as MessageEvent);

    const [message, transfer] = workerScope.postMessage.mock.calls[0]! as [
      { id: number; bitstream: Uint8Array; iccProfile: Uint8Array | null },
      ArrayBuffer[],
    ];
    expect(transfer).toHaveLength(1);
    expect(transfer[0]?.byteLength).toBe(icc ? webp.byteLength : bitstream.byteLength);
    const result = structuredClone(message, { transfer });
    expect(result.id).toBe(7);
    expect(result.bitstream).toEqual(new Uint8Array([0x16, 0, 0, 0x9d, 0x01, 0x2a, 1, 0, 1, 0]));
    expect(result.iccProfile).toEqual(icc ? new Uint8Array([1, 2, 3]) : null);
    if (icc) expect(result.iccProfile?.buffer).toBe(result.bitstream.buffer);
    expect(imageDataInputs).toHaveLength(1);
    expect(imageDataInputs[0]).toMatchObject({ height: 1, width: 1 });
    expect(imageDataInputs[0]?.data).toEqual(new Uint8ClampedArray([0, 0, 0, 255]));
    expect(imageDataInputs[0]?.data.buffer.byteLength).toBe(4);
  });

  it('encodes a direct VideoFrame with rotation and closes it on both success and rejection', async () => {
    const bitstream = new Uint8Array([0x06, 0, 0, 0x9d, 0x01, 0x2a, 2, 0, 1, 0]);
    const webp = new Uint8Array(20 + bitstream.length);
    webp.set([0x52, 0x49, 0x46, 0x46], 0);
    webp.set([0x57, 0x45, 0x42, 0x50], 8);
    webp.set([0x56, 0x50, 0x38, 0x20], 12);
    const view = new DataView(webp.buffer);
    view.setUint32(4, webp.length - 8, true);
    view.setUint32(16, bitstream.length, true);
    webp.set(bitstream, 20);

    class MockVideoFrame {
      closed = false;
      close = vi.fn(() => {
        this.closed = true;
      });
    }
    const drawImage = vi.fn();
    const rotate = vi.fn();
    const translate = vi.fn();
    const setTransform = vi.fn();
    const getContext = vi.fn(() => ({ drawImage, rotate, translate, setTransform }));
    const workerScope: WorkerScopeStub = { onmessage: null, postMessage: vi.fn() };
    vi.stubGlobal('self', workerScope);
    vi.stubGlobal('VideoFrame', MockVideoFrame);
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        getContext = getContext;
        async convertToBlob(): Promise<Blob> {
          return new Blob([webp], { type: 'image/webp' });
        }
      }
    );

    await import('@services/webp-encoder-worker');
    const goodFrame = new MockVideoFrame();
    await workerScope.onmessage?.({
      data: { id: 9, frame: goodFrame, width: 2, height: 1, quality: 0.8, rotation: 90 },
      source: null,
    } as unknown as MessageEvent);

    expect(getContext).toHaveBeenCalledWith('2d', { alpha: false, willReadFrequently: false });
    expect(translate).toHaveBeenCalledWith(2, 0);
    expect(rotate).toHaveBeenCalledWith(Math.PI / 2);
    expect(drawImage).toHaveBeenCalledWith(goodFrame, 0, 0, 1, 2);
    expect(goodFrame.close).toHaveBeenCalled();
    expect(workerScope.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: 9, iccProfile: null }),
      expect.any(Array)
    );

    const badFrame = new MockVideoFrame();
    await workerScope.onmessage?.({
      data: { id: 10, frame: badFrame, width: 100_000, height: 100_000, quality: 0.8 },
      source: null,
    } as unknown as MessageEvent);
    expect(badFrame.close).toHaveBeenCalledOnce();
    expect(workerScope.postMessage).toHaveBeenLastCalledWith({
      id: 10,
      error: 'Invalid WebP encode request',
    });
  });

  it('rejects malformed vp8-init, vp8-encode, gif-init, and gif-encode tagged requests', async () => {
    const workerScope: WorkerScopeStub = { onmessage: null, postMessage: vi.fn() };
    vi.stubGlobal('self', workerScope);
    await import('@services/webp-encoder-worker');

    await workerScope.onmessage?.({
      data: { type: 'vp8-init', id: 1, module: {}, initialPages: 1 },
      source: null,
    } as unknown as MessageEvent);
    expect(workerScope.postMessage).toHaveBeenLastCalledWith({
      type: 'vp8-error',
      id: 1,
      error: 'Invalid VP8 init request',
    });

    const vp8Buf = new Uint8Array(64);
    await workerScope.onmessage?.({
      data: {
        type: 'vp8-encode',
        id: 2,
        pixels: vp8Buf,
        width: 16,
        height: 16,
        stride: 48,
        layout: 4,
        quality: 99,
        outputLimit: 1024,
        externalLiveBytes: 0,
        retainedOutputBytes: 0,
      },
      source: null,
    } as unknown as MessageEvent);
    expect(workerScope.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'vp8-error', id: 2, recycledBuffer: vp8Buf.buffer }),
      [vp8Buf.buffer]
    );

    await workerScope.onmessage?.({
      data: { type: 'gif-init', id: 3, module: null },
      source: null,
    } as unknown as MessageEvent);
    expect(workerScope.postMessage).toHaveBeenLastCalledWith({
      type: 'gif-error',
      id: 3,
      error: 'Invalid GIF init request',
    });

    const gifBuf = new Uint8Array(16);
    await workerScope.onmessage?.({
      data: {
        type: 'gif-encode',
        id: 4,
        rgbaData: gifBuf,
        width: 2,
        height: 2,
        maxColors: 0,
        ditherStrength: 0,
      },
      source: null,
    } as unknown as MessageEvent);
    expect(workerScope.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'gif-error', id: 4, recycledBuffer: gifBuf.buffer }),
      [gifBuf.buffer]
    );
  });

  it('round-trips vp8 and gif tagged WASM worker commands cleanly', async () => {
    const vp8Bytes = readFileSync(
      new URL('../../../crates/owned-vp8/owned-vp8.wasm', import.meta.url)
    );
    const gifBytes = readFileSync(
      new URL('../../../src/services/gif-scalar-quantizer.wasm', import.meta.url)
    );
    const vp8Module = new WebAssembly.Module(vp8Bytes);
    const gifModule = new WebAssembly.Module(gifBytes);

    const workerScope: WorkerScopeStub = { onmessage: null, postMessage: vi.fn() };
    vi.stubGlobal('self', workerScope);
    await import('@services/webp-encoder-worker');

    await workerScope.onmessage?.({
      data: { type: 'vp8-init', id: 10, module: vp8Module, initialPages: 19 },
      source: null,
    } as unknown as MessageEvent);
    expect(workerScope.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'vp8-init-ok', id: 10 })
    );

    const rgb = new Uint8Array(16 * 16 * 3).fill(120);
    await workerScope.onmessage?.({
      data: {
        type: 'vp8-encode',
        id: 11,
        pixels: rgb,
        width: 16,
        height: 16,
        stride: 48,
        layout: 4,
        quality: 75,
        outputLimit: 1024 * 1024,
        externalLiveBytes: rgb.buffer.byteLength,
        retainedOutputBytes: 0,
      },
      source: null,
    } as unknown as MessageEvent);
    const vp8Msg = workerScope.postMessage.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(vp8Msg.type).toBe('vp8-encoded');
    expect(vp8Msg.bitstream).toBeInstanceOf(Uint8Array);
    expect(vp8Msg.recycledBuffer).toBe(rgb.buffer);

    await workerScope.onmessage?.({
      data: { type: 'vp8-retire' },
      source: null,
    } as unknown as MessageEvent);

    await workerScope.onmessage?.({
      data: { type: 'gif-init', id: 20, module: gifModule },
      source: null,
    } as unknown as MessageEvent);
    expect(workerScope.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'gif-init-ok', id: 20 })
    );

    const rgba = new Uint8Array(8 * 8 * 4);
    for (let i = 0; i < rgba.length; i += 4) {
      rgba[i] = (i * 5) & 255;
      rgba[i + 1] = 100;
      rgba[i + 2] = 200;
      rgba[i + 3] = 255;
    }
    await workerScope.onmessage?.({
      data: {
        type: 'gif-encode',
        id: 21,
        rgbaData: rgba,
        width: 8,
        height: 8,
        maxColors: 64,
        ditherStrength: 0,
      },
      source: null,
    } as unknown as MessageEvent);
    const gifMsg = workerScope.postMessage.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(gifMsg.type).toBe('gif-encoded');
    expect(gifMsg.indexed).toBeInstanceOf(Uint8Array);
    expect(gifMsg.compressed).toBeInstanceOf(Uint8Array);
    expect(gifMsg.recycledBuffer).toBe(rgba.buffer);

    await workerScope.onmessage?.({
      data: { type: 'gif-global', palette: gifMsg.palette },
      source: null,
    } as unknown as MessageEvent);

    const rgba2 = rgba.slice();
    await workerScope.onmessage?.({
      data: {
        type: 'gif-encode',
        id: 22,
        rgbaData: rgba2,
        width: 8,
        height: 8,
        maxColors: 64,
        ditherStrength: 0,
      },
      source: null,
    } as unknown as MessageEvent);
    const gifMsg2 = workerScope.postMessage.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(gifMsg2.type).toBe('gif-encoded');
    expect(gifMsg2.useGlobalPalette).toBe(true);

    await workerScope.onmessage?.({
      data: { type: 'gif-retire' },
      source: null,
    } as unknown as MessageEvent);
  });

  it('uses zero-copy native RGBX/BGRX fallback and closes VideoFrame before VP8 encode finishes', async () => {
    const vp8Bytes = readFileSync(
      new URL('../../../crates/owned-vp8/owned-vp8.wasm', import.meta.url)
    );
    const vp8Module = new WebAssembly.Module(vp8Bytes);

    class StubVideoFrame {
      displayWidth = 16;
      displayHeight = 16;
      codedWidth = 16;
      codedHeight = 16;
      closed = false;
      allocationSizeImpl: (opts: VideoFrameCopyToOptions) => number;
      copyToImpl: (
        dest: AllowSharedBufferSource,
        opts: VideoFrameCopyToOptions
      ) => Promise<PlaneLayout[]>;
      constructor(
        allocationSizeImpl: (opts: VideoFrameCopyToOptions) => number,
        copyToImpl: (
          dest: AllowSharedBufferSource,
          opts: VideoFrameCopyToOptions
        ) => Promise<PlaneLayout[]>
      ) {
        this.allocationSizeImpl = allocationSizeImpl;
        this.copyToImpl = copyToImpl;
      }
      allocationSize(opts: VideoFrameCopyToOptions): number {
        return this.allocationSizeImpl(opts);
      }
      copyTo(dest: AllowSharedBufferSource, opts: VideoFrameCopyToOptions): Promise<PlaneLayout[]> {
        return this.copyToImpl(dest, opts);
      }
      close(): void {
        this.closed = true;
      }
    }

    vi.stubGlobal('VideoFrame', StubVideoFrame);
    const workerScope: WorkerScopeStub = { onmessage: null, postMessage: vi.fn() };
    vi.stubGlobal('self', workerScope);
    await import('@services/webp-encoder-worker');

    await workerScope.onmessage?.({
      data: { type: 'vp8-init', id: 1, module: vp8Module, initialPages: 19 },
      source: null,
    } as unknown as MessageEvent);
    expect(workerScope.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'vp8-init-ok', id: 1 })
    );

    const bgrxFormats: string[] = [];
    const frame1 = new StubVideoFrame(
      () => 16 * 16 * 4,
      async (dest, opts) => {
        bgrxFormats.push(String(opts.format));
        if (opts.format === 'BGRA') {
          throw new DOMException('BGRA unsupported', 'NotSupportedError');
        }
        (dest as Uint8Array).fill(128);
        return [{ offset: 0, stride: 16 * 4 }];
      }
    );
    await workerScope.onmessage?.({
      data: {
        type: 'vp8-encode-frame',
        id: 2,
        frame: frame1,
        width: 16,
        height: 16,
        quality: 75,
        rotation: 0,
        outputLimit: 1024 * 1024,
        externalLiveBytes: 16 * 16 * 4,
        retainedOutputBytes: 0,
      },
      source: null,
    } as unknown as MessageEvent);
    expect(bgrxFormats).toEqual(['BGRA', 'BGRX']);
    expect(frame1.closed).toBe(true);
    const msg1 = workerScope.postMessage.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(msg1.type).toBe('vp8-encoded');
    expect(msg1.bitstream).toBeInstanceOf(Uint8Array);

    // Second frame reuses locked BGRX strategy directly (no RGBX retry).
    const frame2Formats: string[] = [];
    const frame2 = new StubVideoFrame(
      () => 16 * 16 * 4,
      async (dest, opts) => {
        frame2Formats.push(String(opts.format));
        (dest as Uint8Array).fill(96);
        return [{ offset: 0, stride: 16 * 4 }];
      }
    );
    await workerScope.onmessage?.({
      data: {
        type: 'vp8-encode-frame',
        id: 3,
        frame: frame2,
        width: 16,
        height: 16,
        quality: 75,
        rotation: 0,
        outputLimit: 1024 * 1024,
        externalLiveBytes: 16 * 16 * 4,
        retainedOutputBytes: 0,
      },
      source: null,
    } as unknown as MessageEvent);
    expect(frame2Formats).toEqual(['BGRX']);
    expect(frame2.closed).toBe(true);
    const msg2 = workerScope.postMessage.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(msg2.type).toBe('vp8-encoded');

    // Fallback to Canvas when native copy fails on a frame.
    const drawImage = vi.fn();
    const getImageData = vi.fn(() => ({
      data: new Uint8ClampedArray(16 * 16 * 4).fill(64),
    }));
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        width: number;
        height: number;
        constructor(w: number, h: number) {
          this.width = w;
          this.height = h;
        }
        getContext() {
          return { drawImage, getImageData, setTransform() {}, translate() {}, rotate() {} };
        }
      }
    );
    const frame3 = new StubVideoFrame(
      () => 16 * 16 * 4,
      async () => {
        throw new DOMException('All native failed', 'NotSupportedError');
      }
    );
    await workerScope.onmessage?.({
      data: {
        type: 'vp8-encode-frame',
        id: 4,
        frame: frame3,
        width: 16,
        height: 16,
        quality: 75,
        rotation: 0,
        outputLimit: 1024 * 1024,
        externalLiveBytes: 16 * 16 * 4,
        retainedOutputBytes: 0,
      },
      source: null,
    } as unknown as MessageEvent);
    expect(drawImage).toHaveBeenCalledOnce();
    expect(frame3.closed).toBe(true);
    const msg3 = workerScope.postMessage.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(msg3.type).toBe('vp8-encoded');

    await workerScope.onmessage?.({
      data: { type: 'vp8-retire' },
      source: null,
    } as unknown as MessageEvent);
  });

  it('uses prepareNativeTransform in gif-encode-frame for 0.5x scale and 90deg rotation without Canvas', async () => {
    const gifBytes = readFileSync(
      new URL('../../../src/services/gif-scalar-quantizer.wasm', import.meta.url)
    );
    const gifModule = new WebAssembly.Module(gifBytes);

    class StubVideoFrame {
      format = 'I420';
      displayWidth = 16;
      displayHeight = 12;
      codedWidth = 16;
      codedHeight = 12;
      visibleRect = { x: 0, y: 0, width: 16, height: 12 };
      rotation = 0;
      flip = false;
      colorSpace = { primaries: null, matrix: null, transfer: null, fullRange: false };
      closed = false;
      allocationSize(): number {
        return 16 * 12 * 4;
      }
      async copyTo(dest: AllowSharedBufferSource): Promise<PlaneLayout[]> {
        (dest as Uint8Array).fill(110);
        return [{ offset: 0, stride: 16 * 4 }];
      }
      close(): void {
        this.closed = true;
      }
    }

    const canvasSpy = vi.fn();
    vi.stubGlobal('VideoFrame', StubVideoFrame);
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        constructor() {
          canvasSpy();
        }
      }
    );
    const workerScope: WorkerScopeStub = { onmessage: null, postMessage: vi.fn() };
    vi.stubGlobal('self', workerScope);
    await import('@services/webp-encoder-worker');

    await workerScope.onmessage?.({
      data: { type: 'gif-init', id: 1, module: gifModule },
      source: null,
    } as unknown as MessageEvent);
    expect(workerScope.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'gif-init-ok', id: 1 })
    );

    const frameScale = new StubVideoFrame();
    await workerScope.onmessage?.({
      data: {
        type: 'gif-encode-frame',
        id: 2,
        frame: frameScale,
        width: 8,
        height: 6,
        maxColors: 32,
        ditherStrength: 0,
        rotation: 0,
      },
      source: null,
    } as unknown as MessageEvent);
    expect(frameScale.closed).toBe(true);
    expect(canvasSpy).not.toHaveBeenCalled();
    const scaleMsg = workerScope.postMessage.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(scaleMsg.type).toBe('gif-encoded');
    expect((scaleMsg.indexed as Uint8Array).byteLength).toBe(8 * 6);

    const frameRot = new StubVideoFrame();
    await workerScope.onmessage?.({
      data: {
        type: 'gif-encode-frame',
        id: 3,
        frame: frameRot,
        width: 12,
        height: 16,
        maxColors: 32,
        ditherStrength: 0,
        rotation: 90,
      },
      source: null,
    } as unknown as MessageEvent);
    expect(frameRot.closed).toBe(true);
    expect(canvasSpy).not.toHaveBeenCalled();
    const rotMsg = workerScope.postMessage.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(rotMsg.type).toBe('gif-encoded');
    expect((rotMsg.indexed as Uint8Array).byteLength).toBe(12 * 16);

    await workerScope.onmessage?.({
      data: { type: 'gif-retire' },
      source: null,
    } as unknown as MessageEvent);
  });

  it('uses vp8_v2_transform_input in vp8-encode-frame for 0.5x scale and 90deg rotation without Canvas', async () => {
    const vp8Bytes = readFileSync(
      new URL('../../../crates/owned-vp8/owned-vp8.wasm', import.meta.url)
    );
    const vp8Module = new WebAssembly.Module(vp8Bytes);

    class StubVideoFrame {
      displayWidth = 32;
      displayHeight = 24;
      codedWidth = 32;
      codedHeight = 24;
      visibleRect = { x: 0, y: 0, width: 32, height: 24 };
      rotation = 0;
      flip = false;
      colorSpace = { primaries: null, matrix: null, transfer: null, fullRange: false };
      closed = false;
      allocationSize(): number {
        return 32 * 24 * 4;
      }
      async copyTo(dest: AllowSharedBufferSource): Promise<PlaneLayout[]> {
        (dest as Uint8Array).fill(110);
        return [{ offset: 0, stride: 32 * 4 }];
      }
      close(): void {
        this.closed = true;
      }
    }

    const canvasSpy = vi.fn();
    vi.stubGlobal('VideoFrame', StubVideoFrame);
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        constructor() {
          canvasSpy();
        }
      }
    );
    const workerScope: WorkerScopeStub = { onmessage: null, postMessage: vi.fn() };
    vi.stubGlobal('self', workerScope);
    await import('@services/webp-encoder-worker');

    await workerScope.onmessage?.({
      data: { type: 'vp8-init', id: 1, module: vp8Module, initialPages: 19 },
      source: null,
    } as unknown as MessageEvent);

    const fScale = new StubVideoFrame();
    await workerScope.onmessage?.({
      data: {
        type: 'vp8-encode-frame',
        id: 2,
        frame: fScale,
        width: 16,
        height: 12,
        quality: 75,
        rotation: 0,
        outputLimit: 1024 * 1024,
        externalLiveBytes: 32 * 24 * 4,
        retainedOutputBytes: 0,
      },
      source: null,
    } as unknown as MessageEvent);
    expect(fScale.closed).toBe(true);
    expect(canvasSpy).not.toHaveBeenCalled();
    const scaleMsg = workerScope.postMessage.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(scaleMsg.type).toBe('vp8-encoded');
    const scaleVp8 = scaleMsg.bitstream as Uint8Array;
    expect(scaleVp8[6]! | (scaleVp8[7]! << 8)).toBe(16);
    expect(scaleVp8[8]! | (scaleVp8[9]! << 8)).toBe(12);

    const fRot = new StubVideoFrame();
    await workerScope.onmessage?.({
      data: {
        type: 'vp8-encode-frame',
        id: 3,
        frame: fRot,
        width: 24,
        height: 32,
        quality: 75,
        rotation: 90,
        outputLimit: 1024 * 1024,
        externalLiveBytes: 32 * 24 * 4 * 2,
        retainedOutputBytes: 0,
      },
      source: null,
    } as unknown as MessageEvent);
    expect(fRot.closed).toBe(true);
    expect(canvasSpy).not.toHaveBeenCalled();
    const rotMsg = workerScope.postMessage.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(rotMsg.type).toBe('vp8-encoded');
    const rotVp8 = rotMsg.bitstream as Uint8Array;
    expect(rotVp8[6]! | (rotVp8[7]! << 8)).toBe(24);
    expect(rotVp8[8]! | (rotVp8[9]! << 8)).toBe(32);

    await workerScope.onmessage?.({
      data: { type: 'vp8-retire' },
      source: null,
    } as unknown as MessageEvent);
  });
});
