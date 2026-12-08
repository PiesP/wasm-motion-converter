// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import type { GifJob, GifJobIdentity } from '@services/gif-chunk-store';
import { createGifDocumentResult } from '@services/gif-document-result';
import { showConfirmation } from '@stores/confirmation-store';
import type { TFunction } from '@t/i18n-types';
import { resultDownloadName } from '@utils/result-download';
import { batch, createSignal, onCleanup, onMount } from 'solid-js';

type Session = ReturnType<typeof createGifDocumentResult>;
export type ConvertTabGif = Session['convert'];

export function useTabGifResult(t: TFunction) {
  const [enabled, setEnabled] = createSignal(false);
  const [job, setJob] = createSignal<GifJob>();
  const [name, setName] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [prepared, setPrepared] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  const [dispatched, setDispatched] = createSignal(false);
  let session: Session | undefined;
  let url: string | undefined;
  let confirmedDeletion: GifJobIdentity | undefined;

  const clear = () => {
    if (url) URL.revokeObjectURL(url);
    url = undefined;
    confirmedDeletion = undefined;
    batch(() => {
      setJob(undefined);
      setPrepared(false);
      setBusy(false);
      setFailed(false);
      setDispatched(false);
      setName('');
    });
  };

  const expire = () => {
    session?.expire();
    session = undefined;
    clear();
    setEnabled(false);
  };
  onMount(() => {
    session = createGifDocumentResult();
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted && !session) session = createGifDocumentResult();
    };
    window.addEventListener('pagehide', expire);
    window.addEventListener('pageshow', restore);
    onCleanup(() => {
      window.removeEventListener('pagehide', expire);
      window.removeEventListener('pageshow', restore);
      expire();
    });
  });

  async function prepare() {
    const selected = job();
    const owner = session;
    if (!owner || !selected || busy()) return;
    setBusy(true);
    setFailed(false);
    try {
      await owner.prepareDownload(selected);
      if (owner === session && selected === job()) setPrepared(true);
    } catch {
      if (owner === session && selected === job()) setFailed(true);
    } finally {
      if (owner === session && selected === job()) setBusy(false);
    }
  }

  const convert: ConvertTabGif = async (file, ...args) => {
    const owner = session;
    if (!owner || job()) throw new Error(t('tabGif.failed'));
    setName(resultDownloadName(file.name, 'image/gif'));
    let selected: GifJob;
    try {
      selected = await owner.convert(file, ...args);
    } catch (error) {
      // A cancelled or interrupted writer can have committed a partial or even a ready GIF.
      const retained = await owner.current().catch(() => undefined);
      if (owner === session && retained) {
        setJob(retained);
        if (retained.phase === 'ready' || retained.phase === 'requested') void prepare();
      }
      throw error;
    }
    if (owner === session) {
      setJob(selected);
      void prepare();
    }
    return selected;
  };

  async function save(event: MouseEvent) {
    const selected = job();
    const owner = session;
    if (!event.isTrusted || event.detail > 1 || !owner || !selected || busy() || !prepared())
      return;
    setBusy(true);
    setFailed(false);
    try {
      const updated = await owner.dispatchDownload(selected, (blob) => {
        const link = document.createElement('a');
        url ??= URL.createObjectURL(blob);
        link.href = url;
        link.download = name();
        link.click();
        setDispatched(true);
      });
      if (owner === session && selected === job()) setJob(updated);
    } catch {
      if (owner === session && selected === job()) {
        setFailed(true);
        // Dispatch and receipt persistence can fail independently. Reconcile only this owner.
        const latest = await owner.current().catch(() => undefined);
        if (owner === session && selected === job() && latest?.generation === selected.generation) {
          setJob(latest);
          setPrepared(false);
        }
      }
    } finally {
      if (owner === session) setBusy(false);
    }
  }

  function confirmDelete() {
    const selected = job();
    const owner = session;
    if (!owner || !selected || busy()) return;
    setBusy(true);
    const release = () => {
      if (owner === session && selected === job()) setBusy(false);
    };
    const discard = async () => {
      if (owner !== session || selected !== job()) return;
      confirmedDeletion = { operation: selected.operation, generation: selected.generation };
      try {
        await owner.discard(selected);
        if (owner === session && selected === job()) clear();
      } catch {
        if (owner !== session) return;
        const retained = await owner.current().catch(() => undefined);
        if (owner !== session || selected !== job()) return;
        if (retained?.generation === selected.generation) setJob(retained);
        setFailed(true);
        setBusy(false);
      }
    };
    if (
      selected.phase === 'retiring' ||
      (confirmedDeletion?.operation === selected.operation &&
        confirmedDeletion.generation === selected.generation)
    ) {
      void discard();
      return;
    }
    showConfirmation(
      [
        {
          severity: 'warning',
          message: t('tabGif.confirm', { name: name() }),
          requiresConfirmation: true,
        },
      ],
      () => void discard(),
      release,
      { title: t('tabGif.delete'), confirmLabel: t('tabGif.delete'), cancelLabel: t('tabGif.keep') }
    );
  }

  return {
    enabled,
    setEnabled,
    job,
    name,
    busy,
    prepared,
    failed,
    dispatched,
    convert,
    prepare,
    save,
    confirmDelete,
  };
}
