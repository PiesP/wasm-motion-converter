// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import type { GifJob, GifJobIdentity } from '@services/gif-chunk-store';
import { createGifDocumentResult } from '@services/gif-document-result';
import {
  dismissConfirmation,
  getConfirmationState,
  showConfirmation,
} from '@stores/confirmation-store';
import type { TFunction } from '@t/i18n-types';
import { getAutoFps } from '@utils/frame-rate';
import { resultDownloadName } from '@utils/result-download';
import { batch, createSignal, onCleanup, onMount } from 'solid-js';

type Session = ReturnType<typeof createGifDocumentResult>;
export type ConvertTabGif = Session['convert'];

export function useTabGifResult(t: TFunction) {
  const [enabled, setEnabled] = createSignal(false);
  const [job, setJob] = createSignal<GifJob>();
  const [name, setName] = createSignal('');
  const [requestedFps, setRequestedFps] = createSignal<number>();
  const [busy, setBusy] = createSignal(false);
  const [prepared, setPrepared] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  const [dispatched, setDispatched] = createSignal(false);
  let session: Session | undefined;
  let url: string | undefined;
  let cancelDeleteDialog: (() => void) | undefined;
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
      setRequestedFps(undefined);
    });
  };

  const expire = () => {
    if (cancelDeleteDialog && getConfirmationState().onCancel === cancelDeleteDialog)
      dismissConfirmation();
    cancelDeleteDialog = undefined;
    session?.expire();
    session = undefined;
    clear();
    setEnabled(false);
  };
  onMount(() => {
    const openSession = () =>
      createGifDocumentResult((sourceName, { manualFps, quality }) => {
        setName(resultDownloadName(sourceName, 'image/gif'));
        setRequestedFps(manualFps ?? getAutoFps('gif', quality));
      });
    session = openSession();
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted && !session) session = openSession();
    };
    window.addEventListener('pagehide', expire);
    window.addEventListener('pageshow', restore);
    onCleanup(() => {
      window.removeEventListener('pagehide', expire);
      window.removeEventListener('pageshow', restore);
      expire();
    });
  });

  async function reconcileFailedAction(owner: Session, selected: GifJob) {
    // A rejected read leaves the last known result available for another attempt.
    const retained = await owner.current().catch(() => selected);
    if (owner !== session || selected !== job()) return;
    if (!retained) {
      clear();
      return;
    }
    batch(() => {
      setJob(retained);
      setPrepared(false);
      setFailed(true);
      setBusy(false);
    });
  }

  async function prepare() {
    const selected = job();
    const owner = session;
    if (!owner || !selected || busy()) return;
    setBusy(true);
    setFailed(false);
    try {
      await owner.prepareDownload(selected);
      if (owner !== session || selected !== job()) return;
      batch(() => {
        setPrepared(true);
        setBusy(false);
      });
      // Conversion and preparation replace the initiating button. An active
      // control means the user has already chosen a different focus target.
      if (document.activeElement === document.body && document.visibilityState === 'visible')
        document.querySelector<HTMLButtonElement>('[data-testid="tab-gif-save"]')?.focus();
    } catch {
      await reconcileFailedAction(owner, selected);
    }
  }

  const convert: ConvertTabGif = async (file, ...args) => {
    const owner = session;
    if (!owner || job()) throw new Error(t('tabGif.failed'));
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
      // Dispatch and receipt persistence can fail independently.
      await reconcileFailedAction(owner, selected);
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
      cancelDeleteDialog = undefined;
      if (owner === session && selected === job()) setBusy(false);
    };
    const discard = async () => {
      if (owner !== session || selected !== job()) return;
      confirmedDeletion = { operation: selected.operation, generation: selected.generation };
      try {
        await owner.discard(selected);
        if (owner === session && selected === job()) clear();
      } catch {
        await reconcileFailedAction(owner, selected);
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
      () => {
        cancelDeleteDialog = undefined;
        void discard();
      },
      release,
      { title: t('tabGif.delete'), confirmLabel: t('tabGif.delete'), cancelLabel: t('tabGif.keep') }
    );
    cancelDeleteDialog = release;
  }

  return {
    enabled,
    setEnabled,
    job,
    name,
    requestedFps,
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
