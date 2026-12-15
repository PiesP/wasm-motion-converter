// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import type { WorkerRequest } from '@services/conversion-worker/types';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('@services/conversion-worker/pipeline-worker', () => ({
  runWorkerPipeline: vi.fn(),
}));

const request = {
  type: 'start',
  requestId: 'document-gif',
  inputBlob: new Blob(['video']),
  documentGif: {
    operation: '00000000-0000-4000-8000-000000000000',
    generation: '00000000-0000-4000-8000-000000000001',
  },
  config: { codec: 'vp8', codedHeight: 16, codedWidth: 16 },
  options: {
    format: 'gif',
    fps: 30,
    maxFrames: 1,
    maxOutputBytes: 1024,
    quality: 'medium',
    scale: 1,
    trimEnd: 0,
    trimStart: 0,
  },
} satisfies WorkerRequest;

async function startWorker() {
  const scope = {
    onmessage: null as ((event: MessageEvent) => Promise<void>) | null,
    postMessage: vi.fn(),
  };
  vi.stubGlobal('self', scope);
  await import('@services/conversion-worker/worker');
  scope.postMessage.mockClear();
  return {
    send: (data: WorkerRequest) => scope.onmessage!(new MessageEvent('message', { data })),
    postMessage: scope.postMessage,
  };
}

describe('document GIF storage loading in the conversion Worker', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.doUnmock('@services/gif-chunk-store');
    vi.resetModules();
  });

  it.each([
    [false, 'GIF_STORAGE_LOAD_FAILED'],
    [true, 'CANCELLED'],
  ] as const)(
    'classifies an import rejection with active cancellation set to %s',
    async (cancel, code) => {
      const loading = Promise.withResolvers<void>();
      const importing = Promise.withResolvers<void>();
      vi.doMock('@services/gif-chunk-store', async () => {
        importing.resolve();
        await loading.promise;
        throw new TypeError('Unfamiliar browser diagnostic');
      });
      const { runWorkerPipeline } = await import('@services/conversion-worker/pipeline-worker');
      vi.mocked(runWorkerPipeline).mockClear();
      const { send, postMessage } = await startWorker();

      const start = send(request);
      await importing.promise;
      if (cancel) await send({ type: 'abort', requestId: request.requestId });
      loading.resolve();
      await start;

      expect(runWorkerPipeline).not.toHaveBeenCalled();
      expect(postMessage).toHaveBeenCalledExactlyOnceWith(
        { type: 'error', requestId: request.requestId, code, message: expect.any(String) },
        []
      );
    }
  );

  it.each(['open', 'attach'] as const)(
    'keeps a post-import %s rejection on the ordinary error path',
    async (stage) => {
      const failure = new TypeError('Failed to fetch dynamically imported module');
      const attachWriter = vi.fn().mockRejectedValue(failure);
      const close = vi.fn();
      const openGifChunkStore = vi.fn().mockResolvedValue({ attachWriter, close });
      if (stage === 'open') openGifChunkStore.mockRejectedValueOnce(failure);
      vi.doMock('@services/gif-chunk-store', () => ({ openGifChunkStore }));
      const { send, postMessage } = await startWorker();

      await send(request);

      expect(openGifChunkStore).toHaveBeenCalledExactlyOnceWith('document');
      expect(close).toHaveBeenCalledTimes(stage === 'open' ? 0 : 1);
      expect(postMessage).toHaveBeenCalledExactlyOnceWith(
        { type: 'error', requestId: request.requestId, code: 'UNKNOWN', message: failure.message },
        []
      );
    }
  );
});
