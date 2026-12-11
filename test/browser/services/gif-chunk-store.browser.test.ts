// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { openGifChunkStore, type GifJobIdentity } from '@services/gif-chunk-store';
import { GifStorageQuotaError } from '@services/gif-storage-quota-error';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import source from '../../fixtures/owned-demux/vp8.webm.base64?raw';

describe('continuous GIF transaction boundaries', () => {
  let store: Awaited<ReturnType<typeof openGifChunkStore>>;
  beforeEach(async () => {
    store = await openGifChunkStore();
  });
  afterEach(async () => {
    const job = await store.current();
    if (job) await store.discard(job);
    store.close();
  });

  it('does not register the verification Worker on a window', async () => {
    const previousHandler = window.onmessage;
    try {
      await expect(import('../validation/persisted-gif.worker')).rejects.toThrow(
        'requires a dedicated Worker'
      );
      expect(window.onmessage).toBe(previousHandler);
    } finally {
      window.onmessage = previousHandler;
    }
  });

  it('encodes the same full GIF in the ordinary and persisted Worker pipelines', async () => {
    const input = new Blob([Uint8Array.from(atob(source.trim()), (c) => c.charCodeAt(0))]);
    let owner: GifJobIdentity | undefined;
    async function run(
      persist: boolean,
      loseCompletion = false
    ): Promise<{ outputBuffer?: Blob; persistedBytes?: number }> {
      const worker = new Worker(new URL('../validation/persisted-gif.worker.ts', import.meta.url), {
        type: 'module',
      });
      try {
        return await new Promise((resolve, reject) => {
          worker.onmessage = ({ data }) => {
            if (data.owned) owner = data.owned;
            else if (data.error) reject(new Error(data.error));
            else resolve(data);
          };
          worker.onerror = (event) => reject(new Error(event.message));
          worker.postMessage({ input, persist, loseCompletion });
        });
      } finally {
        worker.terminate();
      }
    }
    const ordinary = (await run(false)).outputBuffer!;
    const { persistedBytes } = await run(true);
    const published = await store.requestDownload((await store.owned(owner!))!);
    expect(persistedBytes).toBe(ordinary.size);
    expect(new Uint8Array(await published.arrayBuffer())).toEqual(
      new Uint8Array(await ordinary.arrayBuffer())
    );
    await store.discard((await store.owned(owner!))!);
    const stale = owner!;
    await expect(run(true, true)).rejects.toThrow(/after publication/);
    store.close();
    store = await openGifChunkStore();
    expect(await store.owned(stale)).toBeUndefined();
    const recovered = await store.owned(owner!);
    expect(recovered).toMatchObject({ phase: 'ready', bytes: ordinary.size });
    expect(await (await store.requestDownload(recovered!)).arrayBuffer()).toEqual(
      await ordinary.arrayBuffer()
    );
  });

  it('keeps partial jobs private and rejects stale writes after discard and retry', async () => {
    const sink = await store.begin();
    const first = (await store.current())!;
    const block = new Blob(['first']);
    await sink.append(block, 0);
    const partial = (await store.current())!;
    expect(partial).toMatchObject({ bytes: 5, chunks: 1, phase: 'writing' });
    await expect(store.requestDownload(partial)).rejects.toThrow();
    await expect(store.discard(first)).rejects.toThrow();
    await expect(sink.append(block, 0)).rejects.toThrow();
    await expect(sink.publish(10)).rejects.toThrow();
    await expect(store.begin()).rejects.toThrow();
    store.close();
    store = await openGifChunkStore();
    expect(await store.current()).toEqual(partial);
    await store.discard(partial);
    const retry = await store.begin();
    const replacement = (await store.current())!;
    expect(replacement.operation).not.toEqual(first.operation);
    expect(replacement.generation).not.toEqual(first.generation);
    expect(await store.owned(sink.identity)).toBeUndefined();
    expect(await store.owned(retry.identity)).toEqual(replacement);
    await expect(store.discard(partial)).rejects.toThrow();
    await retry.append(block, 0);
    await retry.publish(5);
  });

  it('commits bytes in order, preserves unknown dispatch and requires a fresh retry', async () => {
    const sink = await store.begin();
    await sink.append(new Blob(['GIF']), 0);
    await sink.append(new Blob(['89a']), 3);
    await sink.publish(6);
    const ready = (await store.current())!;
    expect(await (await store.requestDownload(ready)).text()).toBe('GIF89a');
    await expect(store.requestDownload(ready)).rejects.toThrow();
    const requested = (await store.current())!;
    expect(requested.phase).toBe('requested');
    store.close();
    store = await openGifChunkStore();
    expect(await store.current()).toEqual(requested);
    expect(await (await store.requestDownload(requested)).text()).toBe('GIF89a');
  });

  it('keeps a download bound to the selected generation throughout digest verification', async () => {
    const first = await store.begin();
    await first.append(new Blob(['A']), 0);
    await first.publish(1);
    const selected = (await store.owned(first.identity))!;
    let replacement: GifJobIdentity | undefined;
    const readBytes = Blob.prototype.arrayBuffer;
    const read = vi.spyOn(Blob.prototype, 'arrayBuffer').mockImplementationOnce(async function (
      this: Blob
    ) {
      await store.discard(selected);
      const next = await store.begin();
      replacement = next.identity;
      await next.append(new Blob(['B']), 0);
      await next.publish(1);
      Object.assign(selected, await store.owned(next.identity));
      return readBytes.call(this);
    });
    try {
      await expect(store.requestDownload(selected)).rejects.toThrow(/changed during verification/);
      expect(await store.owned(replacement!)).toMatchObject({ phase: 'ready', revision: 2 });
    } finally {
      read.mockRestore();
    }
  });

  it('keeps discard and recovery bound to their caller selection during the database read', async () => {
    const first = await store.begin();
    const selected = (await store.owned(first.identity))!;
    await store.discard(selected);
    const next = await store.begin();
    const replacement = (await store.owned(next.identity))!;
    const lookup = store.owned(selected);
    const discard = store.discard(selected);
    Object.assign(selected, replacement);
    const [found, result] = await Promise.all([lookup, Promise.allSettled([discard])]);
    expect.soft(found).toBeUndefined();
    expect.soft(result[0]).toMatchObject({ status: 'rejected' });
    expect(await store.owned(next.identity)).toEqual(replacement);
  });

  it('rejects a same-length corrupted payload before publishing the logical output', async () => {
    const sink = await store.begin();
    await sink.append(new Blob(['abc']), 0);
    const partial = (await store.current())!;
    const open = indexedDB.open('dropconvert-continuous-gif-v1', 1);
    await new Promise<void>((resolve, reject) => {
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction('chunks', 'readwrite');
        tx.onabort = () => {
          db.close();
          reject(tx.error);
        };
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        const chunks = tx.objectStore('chunks');
        const key = [partial.operation, partial.generation, 0];
        const read = chunks.get(key);
        read.onsuccess = () => {
          chunks.put({ ...read.result, blob: new Blob(['xyz']) }, key);
        };
      };
    });
    await expect(sink.publish(3)).rejects.toThrow(/Invalid persisted/);
    expect(await store.current()).toEqual(partial);
  });

  it('resumes an interrupted multi-transaction discard from its committed boundary', async () => {
    const sink = await store.begin();
    for (let offset = 0; offset < 18; offset++) await sink.append(new Blob(['x']), offset);
    const previous = (await store.owned(sink.identity))!;
    const remove = IDBObjectStore.prototype.delete;
    let removed = 0;
    IDBObjectStore.prototype.delete = function (key) {
      if (this.name === 'chunks' && ++removed === 17) throw new Error('Interrupted discard');
      return remove.call(this, key);
    };
    try {
      await expect(store.discard(previous)).rejects.toThrow(/Interrupted discard/);
    } finally {
      IDBObjectStore.prototype.delete = remove;
    }
    store.close();
    store = await openGifChunkStore();
    const retiring = (await store.owned(sink.identity))!;
    expect(retiring).toMatchObject({ phase: 'retiring', chunks: 2 });
    await expect(store.begin()).rejects.toThrow();
    await expect(store.requestDownload(retiring)).rejects.toThrow();
    await expect(store.discard(previous)).rejects.toThrow();
    await store.discard(retiring);
    expect(await store.current()).toBeUndefined();
  });

  it.each(['quota only', 'explicit abort'] as const)(
    'preserves the committed prefix through a quota transaction with %s',
    async (scenario) => {
      const sink = await store.begin();
      await sink.append(new Blob(['GIF']), 0);
      const prefix = await store.current();
      const quota = new DOMException('', 'QuotaExceededError');
      const cancellation = new DOMException('Owner cancelled', 'AbortError');
      const controller = new AbortController();
      const nativeError = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, 'error')!.get!;
      let failedTransaction: IDBTransaction | undefined;
      const settled = Promise.withResolvers<void>();

      // Use a real IndexedDB abort/rollback. Substitute only the selected transaction's
      // native error so the test is independent of the browser's available disk space.
      const readError = vi
        .spyOn(IDBTransaction.prototype, 'error', 'get')
        .mockImplementation(function (this: IDBTransaction) {
          return this === failedTransaction ? quota : nativeError.call(this);
        });
      const add = IDBObjectStore.prototype.add;
      IDBObjectStore.prototype.add = function (...args) {
        const request = add.apply(this, args);
        if (this.name !== 'chunks') return request;
        const tx = this.transaction;
        failedTransaction = tx;
        tx.addEventListener('abort', () => settled.resolve(), { once: true });
        request.addEventListener(
          'success',
          () => {
            if (scenario === 'explicit abort') controller.abort(cancellation);
            else tx.abort();
          },
          { once: true }
        );
        return request;
      };

      try {
        const append = sink.append(new Blob(['89a']), 3, controller.signal);
        if (scenario === 'explicit abort') {
          await expect(append).rejects.toBe(cancellation);
        } else {
          const error: unknown = await append.catch((cause: unknown) => cause);
          expect(error).toBeInstanceOf(GifStorageQuotaError);
          expect(error).toMatchObject({ cause: quota, code: 'STORAGE_QUOTA_EXCEEDED' });
        }
        await settled.promise;
      } finally {
        IDBObjectStore.prototype.add = add;
        readError.mockRestore();
      }

      expect(await store.current()).toEqual(prefix);
      await sink.append(new Blob(['89a']), 3);
      await sink.publish(6);
      expect(await (await store.prepareDownload((await store.current())!)).text()).toBe('GIF89a');
    }
  );

  it('leaves cancelled or oversized appends outside the acknowledged prefix', async () => {
    const sink = await store.begin();
    const head = await store.current();
    await expect(sink.append(new Blob(['failed']), 0, AbortSignal.abort())).rejects.toThrow();
    await expect(sink.append(new Blob([new Uint8Array(1024 * 1024 + 1)]), 0)).rejects.toThrow();
    expect(await store.current()).toEqual(head);
    const ctrl = new AbortController();
    const add = IDBObjectStore.prototype.add;
    IDBObjectStore.prototype.add = function (...args) {
      const request = add.apply(this, args);
      if (this.name === 'chunks')
        request.addEventListener('success', () => ctrl.abort(), { once: true });
      return request;
    };
    try {
      await expect(sink.append(new Blob(['rollback']), 0, ctrl.signal)).rejects.toMatchObject({
        name: 'AbortError',
      });
    } finally {
      IDBObjectStore.prototype.add = add;
    }
    expect(await store.current()).toEqual(head);
  });
});
