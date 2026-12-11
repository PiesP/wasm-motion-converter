// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { runWorkerPipeline } from '@services/conversion-worker/pipeline-worker';
import type { SerializedConversionOptions } from '@services/conversion-worker/types';
import { openGifChunkStore } from '@services/gif-chunk-store';

const DedicatedScope = Reflect.get(globalThis, 'DedicatedWorkerGlobalScope');
if (typeof DedicatedScope !== 'function' || !(globalThis instanceof DedicatedScope))
  throw new Error('GIF persistence verification requires a dedicated Worker');

self.onmessage = async (
  event: MessageEvent<{ input: Blob; persist: boolean; loseCompletion?: boolean }>
) => {
  // The dedicated Worker's implicit port delivers trusted messages with no origin or source.
  if (!event.isTrusted || event.origin !== '' || event.source !== null) return;
  const { data } = event;
  const store = await openGifChunkStore();
  const options: SerializedConversionOptions = {
    format: 'gif',
    quality: 'high',
    fps: 20,
    scale: 1,
    trimStart: 0,
    trimEnd: 0,
    maxFrames: 9000,
    maxOutputBytes: 512 * 1024 * 1024,
    smartFrameSkip: 'off',
  };
  try {
    const sink = data.persist ? await store.begin() : undefined;
    if (sink) self.postMessage({ owned: sink.identity });
    const report = sink
      ? await runWorkerPipeline(
          data.input,
          options,
          (event) => {
            if (data.loseCompletion && event.type === 'progress' && event.phase === 'assembling')
              throw new Error('Completion reply interrupted after publication');
          },
          crypto.randomUUID(),
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          sink
        )
      : await runWorkerPipeline(data.input, options, () => {}, crypto.randomUUID());
    self.postMessage(report);
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : String(error) });
  } finally {
    store.close();
  }
};
