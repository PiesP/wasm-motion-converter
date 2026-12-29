// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import Button from '@components/ui/Button';
import { useLocale } from '@hooks/use-locale';
import type { useTabGifResult } from '@hooks/use-tab-gif-result';
import { formatBytes } from '@utils/format-utils';
import { Show, type Component } from 'solid-js';

const TabGifResult: Component<{ result: ReturnType<typeof useTabGifResult> }> = (props) => {
  const { t, locale } = useLocale();
  const result = props.result;
  const complete = () => result.job()?.phase === 'ready' || result.job()?.phase === 'requested';
  return (
    <Show when={result.job()}>
      {(job) => (
        <section
          class="mt-8 space-y-3 rounded-lg border border-border-standard bg-bg-panel p-4"
          aria-label={t('result.heading')}
        >
          <h2 class="break-all text-lg font-semibold">{result.name()}</h2>
          <p>{formatBytes(job().bytes, locale())}</p>
          <Show when={complete() && result.requestedFps()}>
            {(fps) => (
              <dl class="flex flex-wrap items-center gap-2 text-sm text-text-secondary">
                <dt>{t('fps.target')}</dt>
                <dd data-result-requested-fps>{t('fps.value', { fps: fps() })}</dd>
              </dl>
            )}
          </Show>
          <p role="status" data-testid="tab-gif-state">
            {t(
              job().phase === 'writing'
                ? 'tabGif.partial'
                : job().phase === 'retiring'
                  ? 'tabGif.retiring'
                  : result.dispatched() || job().phase === 'requested'
                    ? 'tabGif.requested'
                    : result.prepared()
                      ? 'tabGif.ready'
                      : 'tabGif.preparing'
            )}
          </p>
          <Show when={result.failed()}>
            <p role="alert">{t('tabGif.failed')}</p>
          </Show>
          <div class="flex flex-wrap gap-2">
            <Show when={complete()}>
              <Show
                when={result.failed() && !result.prepared()}
                fallback={
                  <Button
                    data-testid="tab-gif-save"
                    disabled={!result.prepared() || result.busy()}
                    onClick={(event) => void result.save(event)}
                  >
                    {t(
                      result.dispatched() || job().phase === 'requested'
                        ? 'tabGif.retry'
                        : 'tabGif.save'
                    )}
                  </Button>
                }
              >
                <Button
                  data-testid="tab-gif-prepare"
                  disabled={result.busy()}
                  onClick={() => void result.prepare()}
                >
                  {t('tabGif.prepare')}
                </Button>
              </Show>
            </Show>
            <Button
              data-testid="tab-gif-delete"
              variant="danger"
              disabled={result.busy()}
              onClick={result.confirmDelete}
            >
              {t('tabGif.delete')}
            </Button>
          </div>
        </section>
      )}
    </Show>
  );
};
export default TabGifResult;
