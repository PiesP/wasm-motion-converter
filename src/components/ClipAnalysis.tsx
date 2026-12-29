// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import type { useClipAnalysis } from '@hooks/use-clip-analysis';
import { useLocale } from '@hooks/use-locale';
import { For, Show } from 'solid-js';

const button =
  'rounded-lg border border-border-standard px-3 py-2 text-sm text-text-primary hover:bg-bg-elevated aria-pressed:border-brand aria-pressed:text-brand focus-visible:outline-brand';
const seconds = (us: number) => (us / 1_000_000).toFixed(6).replace(/0{1,3}$/, '');

export default function ClipAnalysis(props: { analysis: ReturnType<typeof useClipAnalysis> }) {
  const { t } = useLocale();
  const analysis = props.analysis;
  return (
    <div
      class="flex flex-wrap items-center gap-2 text-sm text-text-secondary"
      data-testid="clip-analysis"
    >
      <button type="button" class={button} onClick={analysis.findLoop}>
        {t('clip.find')}
      </button>
      <button type="button" class={button} onClick={analysis.suggest}>
        {t('clip.suggest')}
      </button>
      <Show when={analysis.progress() !== undefined}>
        <progress max="100" value={analysis.progress()} aria-label={t('progress.analyzing')} />
        <button type="button" class={button} onClick={analysis.cancel}>
          {t('clip.stop')}
        </button>
      </Show>
      <div class="w-full space-y-2" aria-live="polite">
        <Show when={analysis.result()} keyed>
          {(value) => (
            <>
              {value.kind === 'loops' && (
                <>
                  <p>
                    {t('clip.searched', { start: seconds(value.start), end: seconds(value.end) })}
                  </p>
                  <Show when={value.ends.length} fallback={<p>{t('clip.noLoop')}</p>}>
                    <div class="flex flex-wrap gap-2">
                      <For each={value.ends}>
                        {(end) => (
                          <button
                            type="button"
                            class={button}
                            aria-pressed={analysis.candidateEnd() === end / 1_000_000}
                            onClick={() => analysis.setCandidateEnd(end / 1_000_000)}
                          >
                            {t('clip.loop', {
                              duration: seconds(end - value.start),
                              end: seconds(end),
                            })}
                          </button>
                        )}
                      </For>
                    </div>
                  </Show>
                </>
              )}
              {value.kind === 'rate' && (
                <p>
                  {t('clip.rate', {
                    rate: value.rate,
                    delta: value.delta > 0 ? '+' + value.delta : value.delta,
                  })}{' '}
                  {value.partial && t('clip.partial')}
                </p>
              )}
              {value.kind === 'none' && <p>{t('clip.none')}</p>}
              {value.kind === 'failed' && <p>{t('clip.failed')}</p>}
              <div class="flex gap-2">
                <Show when={value.kind === 'rate' || analysis.candidateEnd() !== undefined}>
                  <button type="button" class={button} onClick={analysis.apply}>
                    {t('clip.apply')}
                  </button>
                </Show>
                <button type="button" class={button} onClick={analysis.cancel}>
                  {t('clip.dismiss')}
                </button>
              </div>
            </>
          )}
        </Show>
      </div>
    </div>
  );
}
