// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { useTabGifResult } from '@hooks/use-tab-gif-result';
import type { SerializedConversionOptions } from '@services/conversion-worker/types';
import {
  DOCUMENT_GIF_DATABASE,
  openGifChunkStore,
  type GifJobIdentity,
} from '@services/gif-chunk-store';
import { createGifDocumentResult } from '@services/gif-document-result';
import { confirmDialog, dismissConfirmation } from '@stores/confirmation-store';
import { createRoot } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

// Exercise real IndexedDB and Web Locks with a controllable producer at the Worker boundary.
const producer = vi.hoisted(() => vi.fn<(owner: GifJobIdentity) => Promise<number>>());
vi.mock('@services/conversion-worker/main-thread-proxy', () => ({
  runPipelineViaWorker: (...args: unknown[]) => producer(args[7] as GifJobIdentity),
}));

const documents: ReturnType<typeof createGifDocumentResult>[] = [];
function enter() {
  const service = createGifDocumentResult();
  documents.push(service);
  return service;
}
const options: SerializedConversionOptions = {
  format: 'gif',
  quality: 'high',
  fps: 20,
  scale: 1,
  trimStart: 0,
  trimEnd: 0,
  maxFrames: 100,
  maxOutputBytes: 1000,
};
function convert(doc: ReturnType<typeof enter>) {
  return doc.convert(
    new File(['input'], 'input.webm'),
    { codec: 'vp8', codedWidth: 12, codedHeight: 12 },
    options,
    () => undefined
  );
}
async function publish(owner: GifJobIdentity) {
  const store = await openGifChunkStore('document');
  try {
    const writer = await store.attachWriter(owner);
    await writer.append(new Blob(['GIF']), 0);
    await writer.publish(3);
    return 3;
  } finally {
    store.close();
  }
}

afterEach(async () => {
  for (const doc of documents.splice(0)) doc.expire();
  const db = await openGifChunkStore('document');
  const row = await db.current();
  if (row) await db.discard(row);
  db.close();
  producer.mockReset();
});

describe('document-owned GIF result', () => {
  it('preserves a live owner against a second visitor and binds explicit retries and deletes', async () => {
    producer.mockImplementation(publish);
    const original = enter();
    const job = await convert(original);
    const other = enter();
    expect(await other.current()).toBeUndefined();
    await expect(convert(other)).rejects.toThrow(/another document/i);
    const save = vi.fn();
    await expect(other.dispatchDownload(job, save)).rejects.toThrow(/stale/i);
    await expect(other.discard(job)).rejects.toThrow(/stale/i);
    await original.prepareDownload(job);
    expect(save).not.toHaveBeenCalled();
    const first = original.dispatchDownload(job, save);
    expect(save).toHaveBeenCalledTimes(1);
    const requested = await first;
    await expect(original.dispatchDownload(job, save)).rejects.toThrow(/stale/i);
    const retried = await original.dispatchDownload(requested, save);
    expect(save).toHaveBeenCalledTimes(2);
    await original.discard(retried);
    await expect(original.dispatchDownload(retried, save)).rejects.toThrow(/stale/i);
    expect(await original.current()).toBeUndefined();
  });

  it('recovers its published GIF when the Worker reply is lost', async () => {
    producer.mockImplementationOnce(async (owner) => {
      await publish(owner);
      throw new Error('Worker reply lost');
    });
    const doc = enter();
    const job = await convert(doc);
    expect(job).toMatchObject({ phase: 'ready', bytes: 3 });
    expect(await (await doc.prepareDownload(job)).text()).toBe('GIF');
    await doc.discard(job);
  });

  it.each([0, 2])('rejects a conflicting byte count after %i failed reads', async (failures) => {
    const reads = vi.spyOn(IDBObjectStore.prototype, 'get');
    producer.mockImplementationOnce(async (owner) => {
      const bytes = await publish(owner);
      for (let i = 0; i < failures; i++) {
        reads.mockImplementationOnce(() => {
          throw new DOMException('Temporary read failure', 'UnknownError');
        });
      }
      return bytes + 1;
    });
    const doc = enter();
    try {
      await expect(convert(doc)).rejects.toThrow('Stored GIF byte count differs');
    } finally {
      reads.mockRestore();
    }
    const retained = await doc.current();
    expect(retained).toMatchObject({ phase: 'ready', bytes: 3 });
    await expect(convert(enter())).rejects.toThrow(/another document/i);
    expect(await (await doc.prepareDownload(retained!)).text()).toBe('GIF');
    await doc.discard(retained!);
    producer.mockImplementationOnce(publish);
    await doc.discard(await convert(doc));
  });

  it('keeps the original filename and FPS when a later attempt recovers a ready job', async () => {
    const { tab, dispose } = createRoot((dispose) => ({
      tab: useTabGifResult((key) => key),
      dispose,
    }));
    const attempt = (name: string) =>
      tab.convert(
        new File(['input'], name),
        { codec: 'vp8', codedWidth: 12, codedHeight: 12 },
        { ...options, manualFps: name === 'original.webm' ? 8 : 20 },
        () => undefined
      );
    const reads = vi.spyOn(IDBObjectStore.prototype, 'get');
    producer.mockImplementationOnce(async (owner) => {
      await publish(owner);
      reads.mockImplementation(() => {
        throw new DOMException('Temporary read failure', 'UnknownError');
      });
      throw new Error('Worker reply lost');
    });
    try {
      await expect(attempt('original.webm')).rejects.toThrow('Could not clean up stored GIF');
      expect(tab.job()).toBeUndefined();
      reads.mockRestore();
      await expect(attempt('second.webm')).rejects.toThrow('Stored GIF slot unavailable');
      expect(producer).toHaveBeenCalledTimes(1);
      expect(tab.job()?.phase).toBe('ready');
      expect(tab.name()).toBe('original.gif');
      expect(tab.requestedFps()).toBe(8);
      await vi.waitFor(() => expect(tab.busy()).toBe(false));
      expect(tab.prepared()).toBe(true);

      tab.confirmDelete();
      confirmDialog();
      await vi.waitFor(() => expect(tab.job()).toBeUndefined());
      producer.mockImplementationOnce(publish);
      await attempt('second.webm');
      expect(tab.name()).toBe('second.gif');
      expect(tab.requestedFps()).toBe(20);
      await vi.waitFor(() => expect(tab.prepared()).toBe(true));
    } finally {
      reads.mockRestore();
      dismissConfirmation();
      dispose();
    }
  });

  it('discards a stopped writer’s partial chunks and releases the slot', async () => {
    producer
      .mockImplementationOnce(async (owner) => {
        const store = await openGifChunkStore('document');
        try {
          const writer = await store.attachWriter(owner);
          await writer.append(new Blob(['GIF']), 0);
        } finally {
          store.close();
        }
        throw new Error('Producer stopped');
      })
      .mockImplementation(publish);
    const original = enter();
    await expect(convert(original)).rejects.toThrow('Producer stopped');
    expect(await original.current()).toBeUndefined();
    const store = await openGifChunkStore('document');
    try {
      expect(await store.current()).toBeUndefined();
    } finally {
      store.close();
    }
    const other = enter();
    await other.discard(await convert(other));
    await original.discard(await convert(original));
  });

  it('never adopts a partial, erases the orphan on a later visit and leaves experimental jobs alone', async () => {
    const opened = vi.spyOn(indexedDB, 'open');
    try {
      const abandoned = await openGifChunkStore('document');
      try {
        await abandoned.begin();
        expect(await abandoned.current()).toMatchObject({ phase: 'writing', bytes: 0 });
      } finally {
        abandoned.close();
      }
      const later = enter();
      expect(await later.current()).toBeUndefined();
      const db = await openGifChunkStore('document');
      try {
        await vi.waitFor(async () => expect(await db.current()).toBeUndefined());
      } finally {
        db.close();
      }
      expect(new Set(opened.mock.calls.map(([name]) => name))).toEqual(
        new Set([DOCUMENT_GIF_DATABASE])
      );
    } finally {
      opened.mockRestore();
    }
  });

  it('releases a vanished reservation and retries in the same document', async () => {
    producer
      .mockImplementationOnce(async () => {
        await new Promise<void>((resolve, reject) => {
          const removal = indexedDB.deleteDatabase(DOCUMENT_GIF_DATABASE);
          removal.onsuccess = () => resolve();
          removal.onerror = () => reject(removal.error);
        });
        throw new Error('Producer lost its store');
      })
      .mockImplementation(publish);
    const doc = enter();
    await expect(convert(doc)).rejects.toThrow('Stored GIF result is no longer available');
    const other = enter();
    await other.discard(await convert(other));
    await doc.discard(await convert(doc));
  });

  it('hides partial jobs and retries cleanup after storage recovers', async () => {
    const reads = vi.spyOn(IDBObjectStore.prototype, 'get');
    producer
      .mockImplementationOnce(async () => {
        reads.mockImplementation(() => {
          throw new DOMException('Temporary read failure', 'UnknownError');
        });
        throw new Error('Producer stopped');
      })
      .mockImplementation(publish);
    const doc = enter();
    try {
      await expect(convert(doc)).rejects.toThrow('Could not clean up stored GIF');
    } finally {
      reads.mockRestore();
    }
    expect(await doc.current()).toBeUndefined();
    await expect(convert(enter())).rejects.toThrow(/another document/i);
    const recovered = await convert(doc);
    expect(recovered.phase).toBe('ready');
    await doc.discard(recovered);
  });

  it('rejects an old delayed producer after expiry and replacement reservation', async () => {
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    producer
      .mockImplementationOnce(async (owner) => {
        started.resolve();
        await resume.promise;
        return publish(owner);
      })
      .mockImplementation(publish);
    const previous = enter();
    const stale = convert(previous);
    await started.promise;
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    const replacement = enter();
    const next = await convert(replacement);
    resume.resolve();
    await expect(stale).rejects.toThrow(/expired/i);
    expect(await previous.current()).toBeUndefined();
    expect(await replacement.current()).toEqual(next);
    await replacement.discard(next);
  });
});
