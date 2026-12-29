// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { runPipelineViaWorker } from '@services/conversion-worker/main-thread-proxy';
import type {
  SerializedConversionOptions,
  SerializedDecoderConfig,
} from '@services/conversion-worker/types';
import type { ProgressCallback } from '@t/conversion-types';

import {
  DOCUMENT_GIF_DATABASE,
  GIF_CHUNK_STORE_MAX_BYTES,
  openGifChunkStore,
  sameJob,
  type GifJob,
  type GifJobIdentity,
} from './gif-chunk-store';

const LOCK = 'dropconvert-document-gif-output-v1';
type Store = Awaited<ReturnType<typeof openGifChunkStore>>;

export class StoredGifResultLostError extends Error {
  constructor(options?: ErrorOptions) {
    super('Stored GIF result is no longer available', options);
  }
}

async function clearOrphan(store: Store) {
  const orphan = await store.current();
  if (orphan) await store.discard(orphan);
}

// A new visitor may collect application-owned rows only under the same exclusive lock as producers.
// Browsers without database enumeration defer collection until a conversion opens the store.
async function collectOnVisit() {
  if (!navigator.locks || typeof globalThis.indexedDB?.databases !== 'function') return;
  const databases = await indexedDB.databases();
  if (!databases.some((db) => db.name === DOCUMENT_GIF_DATABASE)) return;
  await navigator.locks.request(LOCK, { ifAvailable: true }, async (lock) => {
    if (!lock) return;
    const store = await openGifChunkStore('document');
    try {
      await clearOrphan(store);
    } finally {
      store.close();
    }
  });
}

/** A cooperative same-origin owner that never exposes a result from a previous Document. */
export function createGifDocumentResult(
  onReserved?: (sourceName: string, options: SerializedConversionOptions) => void
) {
  const lifetime = new AbortController();
  // A failed opportunistic cleanup is retried before the next conversion is admitted.
  const visited = collectOnVisit().catch(() => undefined);
  let store: Store | undefined;
  let identity: GifJobIdentity | undefined;
  let selected: GifJob | undefined;
  let prepared: Blob | undefined;
  let busy = false;
  let cleanupPending = false;
  let releaseLease: (() => void) | undefined;
  let leaseFinished: Promise<void> | undefined;

  function release() {
    store?.close();
    store = undefined;
    identity = undefined;
    cleanupPending = false;
    selected = undefined;
    prepared = undefined;
    releaseLease?.();
    releaseLease = undefined;
  }

  function expire() {
    lifetime.abort();
    release();
    window.removeEventListener('pagehide', expire);
  }
  window.addEventListener('pagehide', expire, { once: true });

  async function acquire() {
    lifetime.signal.throwIfAborted();
    if (!navigator.locks) throw new Error('Stored GIF requires Web Locks');
    const acquired = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    releaseLease = held.resolve;
    leaseFinished = navigator.locks
      .request(LOCK, { ifAvailable: true }, async (lock) => {
        if (!lock || lifetime.signal.aborted) {
          acquired.reject(
            lifetime.signal.aborted
              ? lifetime.signal.reason
              : new Error('Another document owns the stored GIF slot')
          );
          return;
        }
        acquired.resolve();
        await held.promise;
      })
      .catch(acquired.reject);
    await acquired.promise;
  }

  function observe(job: GifJob) {
    if (
      selected &&
      selected.operation === job.operation &&
      selected.generation === job.generation &&
      selected.revision > job.revision
    )
      return selected;
    selected = Object.freeze({ ...job });
    return selected;
  }

  async function readOwned() {
    const ownStore = store;
    const owner = identity;
    if (!ownStore || !owner || lifetime.signal.aborted) return undefined;
    let job: GifJob | undefined;
    try {
      job = await ownStore.owned(owner);
    } catch {
      // Clearing site data can close a live IDB connection. Only a successful
      // read under our lease can establish that the reserved generation is gone.
      const reopened = await openGifChunkStore('document');
      if (identity !== owner) {
        reopened.close();
        return undefined;
      }
      store?.close();
      store = reopened;
      job = await reopened.owned(owner);
    }
    if (identity !== owner) return undefined;
    if (!job) {
      release();
      await leaseFinished;
      return undefined;
    }
    return observe(job);
  }

  async function current() {
    const job = await readOwned();
    if (cleanupPending && job?.phase !== 'ready') return undefined;
    return job;
  }

  async function reconcileStoppedWriter() {
    try {
      const job = await readOwned();
      if (job?.phase === 'writing' || job?.phase === 'retiring') {
        const ownedStore = store;
        if (!ownedStore) return { job: undefined, discarded: false };
        await ownedStore.discard(job);
        release();
        await leaseFinished;
        return { job: undefined, discarded: true };
      }
      cleanupPending = false;
      return { job, discarded: false };
    } catch (cause) {
      throw new Error('Could not clean up stored GIF. Retry conversion to finish cleanup.', {
        cause,
      });
    }
  }

  async function convert(
    file: File,
    config: SerializedDecoderConfig,
    options: SerializedConversionOptions,
    onProgress: ProgressCallback,
    signal?: AbortSignal,
    duration?: number,
    framerate?: number
  ) {
    lifetime.signal.throwIfAborted();
    if (options.format !== 'gif' || busy) throw new Error('Stored GIF slot unavailable');
    busy = true;
    const running = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
    let reserved = false;
    let reportedBytes: number | undefined;
    let ready: GifJob;
    try {
      if (identity) {
        const retained = cleanupPending ? (await reconcileStoppedWriter()).job : await readOwned();
        if (retained) throw new Error('Stored GIF slot unavailable');
      }
      await visited;
      await acquire();
      running.throwIfAborted();
      const opened = await openGifChunkStore('document');
      if (lifetime.signal.aborted) {
        opened.close();
        lifetime.signal.throwIfAborted();
      }
      store = opened;
      await clearOrphan(opened);
      running.throwIfAborted();
      const writer = await opened.begin();
      lifetime.signal.throwIfAborted();
      identity = writer.identity;
      reserved = true;
      // A later attempt may recover this generation before it can reserve its own slot.
      onReserved?.(file.name, options);
      running.throwIfAborted();
      reportedBytes = await runPipelineViaWorker(
        file,
        config,
        { ...options, maxOutputBytes: GIF_CHUNK_STORE_MAX_BYTES },
        onProgress,
        running,
        duration,
        framerate,
        identity
      );
      const job = await current();
      if (job?.phase !== 'ready') throw new Error('Missing stored GIF result');
      ready = job;
    } catch (error) {
      // The dedicated Worker has settled. Its exact generation may already be published.
      // Keep the lease if storage prevents cleanup so the next conversion can retry it.
      if (!reserved) {
        if (!identity) release();
        throw error;
      }
      cleanupPending = true;
      const { job, discarded } = await reconcileStoppedWriter();
      if (running.aborted || discarded) throw error;
      if (!job) throw new StoredGifResultLostError({ cause: error });
      if (job.phase !== 'ready') throw error;
      ready = job;
    } finally {
      busy = false;
    }
    // Recovery can supply a lost reply, but cannot override an explicit byte count.
    if (reportedBytes !== undefined && ready.bytes !== reportedBytes)
      throw new Error('Stored GIF byte count differs from the Worker reply');
    return ready;
  }

  function assertSelection(job: GifJob): Store {
    lifetime.signal.throwIfAborted();
    if (!store || busy || !sameJob(selected, job)) throw new Error('Stale stored GIF selection');
    return store;
  }

  async function prepareDownload(job: GifJob) {
    const ownedStore = assertSelection(job);
    busy = true;
    try {
      const blob = await ownedStore.prepareDownload(job);
      lifetime.signal.throwIfAborted();
      prepared = blob;
      return blob;
    } finally {
      busy = false;
    }
  }

  async function dispatchDownload(job: GifJob, dispatch: (blob: Blob) => void) {
    const ownedStore = assertSelection(job);
    if (!prepared || (job.phase !== 'ready' && job.phase !== 'requested'))
      throw new Error('Stored GIF is not prepared');
    const original = { ...job };
    busy = true;
    try {
      // Dispatch inside the caller's trusted gesture, before the first await.
      dispatch(prepared);
      const updated = await ownedStore.recordRequest(original);
      lifetime.signal.throwIfAborted();
      return observe(updated);
    } finally {
      busy = false;
    }
  }

  async function discard(job: GifJob) {
    const ownedStore = assertSelection(job);
    busy = true;
    try {
      await ownedStore.discard(job);
      release();
      await leaseFinished;
    } catch (error) {
      await current().catch(() => undefined);
      throw error;
    } finally {
      busy = false;
    }
  }

  return { convert, current, prepareDownload, dispatchDownload, discard, expire };
}
