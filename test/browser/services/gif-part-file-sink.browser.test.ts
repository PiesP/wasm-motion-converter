// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { createGifPartFileSink } from '@services/gif-part-file-sink';
import { expect, it, vi } from 'vite-plus/test';

const bytes = Uint8Array.from(
  atob('R0lGODlhAQABAIABAAAAAP///yH5BAEAAAEALAAAAAABAAEAAAICRAEAOw=='),
  (character) => character.charCodeAt(0)
).buffer;
const part = { index: 1, startCs: 0, endCs: 50, frameCount: 1, bytes };
const partFilename = 'part-0001_0-50cs_2222222222224222.gif';
const manifestFilename = 'parts_4444444444444444.json';

function seedNames(): void {
  vi.spyOn(crypto, 'randomUUID')
    .mockReturnValueOnce('11111111-1111-4111-8111-111111111111')
    .mockReturnValueOnce('22222222-2222-4222-8222-222222222222')
    .mockReturnValueOnce('33333333-3333-4333-8333-333333333333')
    .mockReturnValueOnce('44444444-4444-4444-8444-444444444444');
}

async function withFolder(
  run: (folder: FileSystemDirectoryHandle) => Promise<void>
): Promise<void> {
  const root = await navigator.storage.getDirectory();
  const folder = await root.getDirectoryHandle(crypto.randomUUID(), { create: true });
  try {
    await run(folder);
  } finally {
    vi.restoreAllMocks();
    await root.removeEntry(folder.name, { recursive: true });
  }
}

it('saves exact GIF parts with a relative presentation index', async () => {
  await withFolder(async (folder) => {
    seedNames();
    const sink = createGifPartFileSink(folder);
    const { signal } = new AbortController();
    await sink.save(part, signal);
    await sink.save({ ...part, index: 2, startCs: 50, endCs: 100 }, signal);
    await sink.finish(signal);
    const result = await folder.getDirectoryHandle(sink.folderName);
    const first = await (await result.getFileHandle(partFilename)).getFile();
    expect(await first.arrayBuffer()).toEqual(bytes);
    const manifest = await (await result.getFileHandle(manifestFilename)).getFile();
    expect(JSON.parse(await manifest.text())).toEqual({
      version: 1,
      timelineUnit: 'centiseconds',
      parts: [
        {
          index: 1,
          startCs: 0,
          endCs: 50,
          frameCount: 1,
          filename: partFilename,
          bytes: bytes.byteLength,
        },
        {
          index: 2,
          startCs: 50,
          endCs: 100,
          frameCount: 1,
          filename: 'part-0002_50-100cs_3333333333334333.gif',
          bytes: bytes.byteLength,
        },
      ],
    });
  });
});

it('removes an uncommitted file when Stop precedes close', async () => {
  await withFolder(async (folder) => {
    seedNames();
    const sink = createGifPartFileSink(folder);
    const stop = new AbortController();
    const written = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const nativeWrite = FileSystemWritableFileStream.prototype.write;
    vi.spyOn(FileSystemWritableFileStream.prototype, 'write').mockImplementation(async function (
      this: FileSystemWritableFileStream,
      data
    ) {
      await nativeWrite.call(this, data);
      written.resolve();
      await release.promise;
    });
    const saving = sink.save(part, stop.signal);
    const settlement = expect(saving).rejects.toMatchObject({ name: 'AbortError' });
    try {
      await written.promise;
      stop.abort();
      expect(sink.count).toBe(0);
    } finally {
      release.resolve();
      await settlement;
    }
    await sink.removeEmptyFolder();
    await expect(folder.getDirectoryHandle(sink.folderName)).rejects.toMatchObject({
      name: 'NotFoundError',
    });
  });
});

it('preserves the file when native close wins a racing Stop', async () => {
  await withFolder(async (folder) => {
    seedNames();
    const sink = createGifPartFileSink(folder);
    const stop = new AbortController();
    const closed = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const nativeClose = FileSystemWritableFileStream.prototype.close;
    vi.spyOn(FileSystemWritableFileStream.prototype, 'close').mockImplementation(async function (
      this: FileSystemWritableFileStream
    ) {
      await nativeClose.call(this);
      closed.resolve();
      await release.promise;
    });
    const saving = sink.save(part, stop.signal);
    try {
      await closed.promise;
      stop.abort();
    } finally {
      release.resolve();
      await saving;
    }
    expect(sink.count).toBe(1);
    await sink.removeEmptyFolder();
    const result = await folder.getDirectoryHandle(sink.folderName);
    const first = await (await result.getFileHandle(partFilename)).getFile();
    expect(await first.arrayBuffer()).toEqual(bytes);
    await expect(result.getFileHandle(manifestFilename)).rejects.toMatchObject({
      name: 'NotFoundError',
    });
  });
});

it('keeps data from a file created between absence check and acquisition', async () => {
  await withFolder(async (folder) => {
    seedNames();
    const sink = createGifPartFileSink(folder);
    const originalGet = FileSystemDirectoryHandle.prototype.getFileHandle;
    vi.spyOn(FileSystemDirectoryHandle.prototype, 'getFileHandle').mockImplementation(
      async function (this: FileSystemDirectoryHandle, name, options) {
        const handle = await originalGet.call(this, name, options);
        if (name === partFilename && options?.create) {
          const foreign = await handle.createWritable();
          await foreign.write('another writer');
          await foreign.close();
        }
        return handle;
      }
    );
    await expect(sink.save(part, new AbortController().signal)).rejects.toThrow(
      'already contains data'
    );
    expect(sink.count).toBe(0);
    const result = await folder.getDirectoryHandle(sink.folderName);
    const first = await (await result.getFileHandle(partFilename)).getFile();
    expect(await first.text()).toBe('another writer');
  });
});

it.each(['part', 'manifest'] as const)(
  'removes an empty %s after a failed initial snapshot',
  async (kind) => {
    await withFolder(async (folder) => {
      seedNames();
      const sink = createGifPartFileSink(folder);
      const { signal } = new AbortController();
      if (kind === 'manifest') await sink.save(part, signal);

      const filename = kind === 'manifest' ? 'parts_3333333333334333.json' : partFilename;
      const failure = new DOMException('Initial snapshot failed', 'NotReadableError');
      vi.spyOn(FileSystemFileHandle.prototype, 'getFile').mockRejectedValueOnce(failure);
      const saving = kind === 'manifest' ? sink.finish(signal) : sink.save(part, signal);
      await expect(saving).rejects.toBe(failure);

      const result = await folder.getDirectoryHandle(sink.folderName);
      await expect(result.getFileHandle(filename)).rejects.toMatchObject({ name: 'NotFoundError' });
      await sink.removeEmptyFolder();
      if (kind === 'part') {
        await expect(folder.getDirectoryHandle(sink.folderName)).rejects.toMatchObject({
          name: 'NotFoundError',
        });
      } else {
        const first = await (await result.getFileHandle(partFilename)).getFile();
        expect(await first.arrayBuffer()).toEqual(bytes);
        await sink.finish(signal);
        await expect(result.getFileHandle(manifestFilename)).resolves.toBeDefined();
      }
    });
  }
);

it('preserves data discovered while checking a failed initial snapshot', async () => {
  await withFolder(async (folder) => {
    seedNames();
    const sink = createGifPartFileSink(folder);
    const failure = new DOMException('Initial snapshot failed', 'NotReadableError');
    vi.spyOn(FileSystemFileHandle.prototype, 'getFile').mockImplementationOnce(async function (
      this: FileSystemFileHandle
    ) {
      const writer = await this.createWritable();
      await writer.write('another writer');
      await writer.close();
      throw failure;
    });

    await expect(sink.save(part, new AbortController().signal)).rejects.toMatchObject({
      errors: [failure, expect.any(Error)],
    });
    expect(sink.count).toBe(0);
    const result = await folder.getDirectoryHandle(sink.folderName);
    const first = await (await result.getFileHandle(partFilename)).getFile();
    expect(await first.text()).toBe('another writer');
  });
});

it('leaves an entry in place when both snapshots fail', async () => {
  await withFolder(async (folder) => {
    seedNames();
    const sink = createGifPartFileSink(folder);
    const failure = new DOMException('Initial snapshot failed', 'NotReadableError');
    const cleanupFailure = new DOMException('Still unreadable', 'NotReadableError');
    vi.spyOn(FileSystemFileHandle.prototype, 'getFile')
      .mockRejectedValueOnce(failure)
      .mockRejectedValueOnce(cleanupFailure);

    await expect(sink.save(part, new AbortController().signal)).rejects.toMatchObject({
      errors: [failure, cleanupFailure],
    });
    expect(sink.count).toBe(0);
    const result = await folder.getDirectoryHandle(sink.folderName);
    await expect(result.getFileHandle(partFilename)).resolves.toBeDefined();
  });
});

it('preserves data written after the first empty snapshot if opening the writer fails', async () => {
  await withFolder(async (folder) => {
    seedNames();
    const sink = createGifPartFileSink(folder);
    const failure = new DOMException('Writer open failed', 'NotAllowedError');
    const open = FileSystemFileHandle.prototype.createWritable;
    vi.spyOn(FileSystemFileHandle.prototype, 'createWritable').mockImplementationOnce(
      async function (this: FileSystemFileHandle) {
        const writer = await open.call(this);
        await writer.write('another writer');
        await writer.close();
        throw failure;
      }
    );
    await expect(sink.save(part, new AbortController().signal)).rejects.toMatchObject({
      errors: [failure, expect.any(Error)],
    });
    const result = await folder.getDirectoryHandle(sink.folderName);
    const first = await (await result.getFileHandle(partFilename)).getFile();
    expect(await first.text()).toBe('another writer');
    expect(sink.count).toBe(0);
  });
});

it.each([
  ['part', 'opening'],
  ['part', 'staging'],
  ['manifest', 'opening'],
  ['manifest', 'staging'],
] as const)('preserves separately published data for the %s while %s', async (kind, phase) => {
  await withFolder(async (folder) => {
    seedNames();
    const sink = createGifPartFileSink(folder);
    const { signal } = new AbortController();
    if (kind === 'manifest') await sink.save(part, signal);

    const filename = kind === 'manifest' ? 'parts_3333333333334333.json' : partFilename;
    const nativeOpen = FileSystemFileHandle.prototype.createWritable;
    const nativeWrite = FileSystemWritableFileStream.prototype.write;
    const abort = vi.spyOn(FileSystemWritableFileStream.prototype, 'abort');
    vi.spyOn(FileSystemFileHandle.prototype, 'createWritable').mockImplementationOnce(
      async function (this: FileSystemFileHandle, options) {
        const publishElsewhere = async () => {
          const foreign = await nativeOpen.call(this);
          await nativeWrite.call(foreign, 'separately published data');
          await foreign.close();
        };
        if (phase === 'opening') await publishElsewhere();
        const own = await nativeOpen.call(this, options);
        if (phase === 'staging') {
          vi.spyOn(own, 'write').mockImplementationOnce(async (data) => {
            await nativeWrite.call(own, data);
            await publishElsewhere();
          });
        }
        return own;
      }
    );
    const saving = kind === 'manifest' ? sink.finish(signal) : sink.save(part, signal);
    const [settlement] = await Promise.allSettled([saving]);
    const result = await folder.getDirectoryHandle(sink.folderName);
    const file = await (await result.getFileHandle(filename)).getFile();
    expect.soft(await file.text()).toBe('separately published data');
    expect.soft(settlement).toMatchObject({
      status: 'rejected',
      reason: expect.objectContaining({ message: 'The output entry already contains data' }),
    });
    expect.soft(sink.count).toBe(kind === 'manifest' ? 1 : 0);
    expect(abort).toHaveBeenCalledOnce();
  });
});
