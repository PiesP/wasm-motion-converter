// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { BYTES_PER_MB, GIF_CHUNK_STORE_MAX_BYTES } from '@utils/constants';

import type { GifChunkSink } from './gif-encoder-service';
import { GifStorageQuotaError } from './gif-storage-quota-error';

export const DOCUMENT_GIF_DATABASE = 'dropconvert-document-gif-v1';
export { GIF_CHUNK_STORE_MAX_BYTES };
const MAX_CHUNKS = 1024;
const DELETE_BATCH = 16;
const SLOT = 'output';

export interface GifJobIdentity {
  readonly operation: string;
  readonly generation: string;
}

export interface GifJob extends GifJobIdentity {
  revision: number;
  bytes: number;
  chunks: number;
  phase: 'writing' | 'ready' | 'requested' | 'retiring';
}

interface StoredChunk {
  offset: number;
  size: number;
  digest: string;
  blob: Blob;
}

function result<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function transaction<T>(
  db: IDBDatabase,
  mode: IDBTransactionMode,
  run: (tx: IDBTransaction) => Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  signal?.throwIfAborted();
  const tx = db.transaction(
    ['jobs', 'chunks'],
    mode,
    mode === 'readwrite' ? { durability: 'strict' } : undefined
  );
  const abort = () => {
    try {
      tx.abort();
    } catch {
      // Completion and cancellation can race. The retained job determines the outcome.
    }
  };
  signal?.addEventListener('abort', abort, { once: true });
  const end = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new DOMException('Transaction aborted', 'AbortError'));
  });
  try {
    const [value] = await Promise.all([run(tx), end]);
    return value;
  } catch (error) {
    abort();
    await end.catch(() => undefined);
    signal?.throwIfAborted();
    if (mode === 'readwrite') {
      const cause =
        error instanceof DOMException && error.name === 'QuotaExceededError' ? error : tx.error;
      if (cause?.name === 'QuotaExceededError') throw new GifStorageQuotaError(cause);
    }
    throw error;
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}

async function digest(input: Blob | Uint8Array): Promise<string> {
  const buffer = input instanceof Uint8Array ? input : await input.arrayBuffer();
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer as BufferSource));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function sameJob(head: GifJob | undefined, expected: GifJob): head is GifJob {
  return (
    head?.operation === expected.operation &&
    head.generation === expected.generation &&
    head.revision === expected.revision &&
    head.phase === expected.phase &&
    head.bytes === expected.bytes &&
    head.chunks === expected.chunks
  );
}

function chunkKey(job: GifJob, index: number): IDBValidKey {
  return [job.operation, job.generation, index];
}

/** One bounded output per origin and database. Interrupted jobs remain visible to their owner. */
export async function openGifChunkStore(scope: 'experiment' | 'document' = 'experiment') {
  const open = indexedDB.open(
    scope === 'document' ? DOCUMENT_GIF_DATABASE : 'dropconvert-continuous-gif-v1',
    1
  );
  open.onupgradeneeded = () => {
    open.result.createObjectStore('jobs');
    open.result.createObjectStore('chunks');
  };
  const db = await result(open);
  db.onversionchange = () => db.close();

  const current = () =>
    transaction(
      db,
      'readonly',
      async (tx) => (await result(tx.objectStore('jobs').get(SLOT))) as GifJob | undefined
    );

  /** Reconcile the producer's own commit after an interrupted reply, including after reload. */
  async function owned({ operation, generation }: GifJobIdentity): Promise<GifJob | undefined> {
    const head = await current();
    return head?.operation === operation && head.generation === generation ? head : undefined;
  }

  async function change(
    expected: GifJob,
    update: (job: GifJob, tx: IDBTransaction) => Promise<void>,
    signal?: AbortSignal
  ): Promise<GifJob> {
    return transaction(
      db,
      'readwrite',
      async (tx) => {
        const jobs = tx.objectStore('jobs');
        const head = (await result(jobs.get(SLOT))) as GifJob | undefined;
        if (!sameJob(head, expected)) throw new Error('Stale GIF operation or revision');
        await update(head, tx);
        head.revision++;
        await result(jobs.put(head, SLOT));
        return head;
      },
      signal
    );
  }

  async function verifyChunks(
    expected: GifJob,
    parts?: Blob[],
    signal?: AbortSignal
  ): Promise<void> {
    if (expected.phase === 'retiring' || expected.chunks < 1 || expected.chunks > MAX_CHUNKS)
      throw new Error('GIF output unavailable');
    const readChunk = (index: number) =>
      transaction(
        db,
        'readonly',
        async (tx) =>
          (await result(tx.objectStore('chunks').get(chunkKey(expected, index)))) as
            | StoredChunk
            | undefined,
        signal
      );
    let offset = 0;
    // Overlap chunk i+1's readonly IDB fetch with chunk i's SHA-256 digest
    // (bounded concurrency 2; at most two <=1 MiB chunks in flight).
    let nextRead: Promise<StoredChunk | undefined> | undefined = readChunk(0);
    try {
      for (let index = 0; index < expected.chunks; index++) {
        const currentRead = nextRead!;
        nextRead = undefined;
        const row = await currentRead;
        if (
          !row ||
          row.offset !== offset ||
          row.size < 1 ||
          row.size > BYTES_PER_MB ||
          row.blob.size !== row.size
        )
          throw new Error('Invalid persisted GIF chunk');
        if (index + 1 < expected.chunks) {
          const prefetch = readChunk(index + 1);
          prefetch.catch(() => undefined);
          nextRead = prefetch;
        }
        if (row.digest !== (await digest(row.blob))) throw new Error('Invalid persisted GIF chunk');
        parts?.push(row.blob);
        offset += row.size;
      }
    } finally {
      await nextRead?.catch(() => undefined);
    }
    if (offset !== expected.bytes || !sameJob(await current(), expected))
      throw new Error('GIF output changed during verification');
  }

  async function begin(): Promise<GifChunkSink & { readonly identity: GifJobIdentity }> {
    const identity = Object.freeze({
      operation: crypto.randomUUID(),
      generation: crypto.randomUUID(),
    });
    const head: GifJob = {
      ...identity,
      revision: 0,
      bytes: 0,
      chunks: 0,
      phase: 'writing',
    };
    await transaction(db, 'readwrite', async (tx) => {
      await result(tx.objectStore('jobs').add(head, SLOT));
    });
    return writer(head);
  }

  // Workers attach only to a document's already reserved generation; they may never create it.
  async function attachWriter(identity: GifJobIdentity) {
    const head = await owned(identity);
    if (!head || head.phase !== 'writing' || head.revision !== 0)
      throw new Error('GIF writer reservation expired');
    return writer(head);
  }

  function writer(first: GifJob): GifChunkSink & { readonly identity: GifJobIdentity } {
    let head = first;
    const identity = Object.freeze({ operation: head.operation, generation: head.generation });
    return {
      identity,
      async append(blob, offset, signal, precomputedBytes?: Uint8Array) {
        const expected = head;
        if (
          expected.phase !== 'writing' ||
          offset !== expected.bytes ||
          blob.size < 1 ||
          blob.size > BYTES_PER_MB ||
          expected.bytes + blob.size > GIF_CHUNK_STORE_MAX_BYTES ||
          expected.chunks >= MAX_CHUNKS
        )
          throw new Error('Invalid GIF chunk extent');
        const hash = await digest(precomputedBytes ?? blob);
        head = await change(
          expected,
          async (job, tx) => {
            await result(
              tx
                .objectStore('chunks')
                .add(
                  { offset, size: blob.size, digest: hash, blob } satisfies StoredChunk,
                  chunkKey(job, job.chunks)
                )
            );
            job.chunks++;
            job.bytes += blob.size;
          },
          signal
        );
      },
      async publish(bytes, signal) {
        const expected = head;
        if (expected.phase !== 'writing' || expected.bytes !== bytes)
          throw new Error('Invalid GIF publication');
        await verifyChunks(expected, undefined, signal);
        head = await change(
          expected,
          async (job) => {
            job.phase = 'ready';
          },
          signal
        );
      },
    };
  }

  async function prepareDownload(selected: GifJob): Promise<Blob> {
    // Keep the original selection through every asynchronous chunk read and the final commit.
    const expected = { ...selected };
    if (expected.phase !== 'ready' && expected.phase !== 'requested')
      throw new Error('GIF is unavailable for download');
    const parts: Blob[] = [];
    await verifyChunks(expected, parts);
    return new Blob(parts, { type: 'image/gif' });
  }

  async function recordRequest(selected: GifJob): Promise<GifJob> {
    if (selected.phase !== 'ready' && selected.phase !== 'requested')
      throw new Error('GIF is unavailable for download');
    return change({ ...selected }, async (job) => {
      job.phase = 'requested';
    });
  }

  async function requestDownload(selected: GifJob): Promise<Blob> {
    const expected = { ...selected };
    const blob = await prepareDownload(expected);
    await recordRequest(expected);
    // The caller owns the trusted download action. Physical settlement stays unknown.
    return blob;
  }

  async function discard(selected: GifJob): Promise<void> {
    let head = await change({ ...selected }, async (job) => {
      job.phase = 'retiring';
    });
    while (head.chunks > 0) {
      head = await change(head, async (job, tx) => {
        const end = job.chunks;
        const start = Math.max(0, end - DELETE_BATCH);
        for (let index = start; index < end; index++)
          await result(tx.objectStore('chunks').delete(chunkKey(job, index)));
        job.chunks = start;
      });
    }
    await transaction(db, 'readwrite', async (tx) => {
      const jobs = tx.objectStore('jobs');
      if (!sameJob(await result(jobs.get(SLOT)), head)) throw new Error('Stale GIF discard');
      await result(jobs.delete(SLOT));
    });
  }

  return {
    begin,
    attachWriter,
    current,
    owned,
    prepareDownload,
    recordRequest,
    requestDownload,
    discard,
    close: () => db.close(),
  };
}
