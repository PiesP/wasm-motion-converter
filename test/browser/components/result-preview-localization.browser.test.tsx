// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { expect, it, vi } from 'vite-plus/test';

import { mountResultPreviewHarness } from './rendered-design-harness';

it.each([
  {
    locale: 'en',
    downloadLabel: 'Download GIF file',
    resultLabel: 'GIF conversion results:',
  },
  {
    locale: 'ko',
    downloadLabel: 'GIF 파일 다운로드',
    resultLabel: 'GIF 변환 결과:',
  },
  {
    locale: 'ar',
    downloadLabel: 'تنزيل ملف GIF',
    resultLabel: 'نتائج التحويل بتنسيق GIF:',
  },
] as const)('renders the literal download filename in $locale result labels', async (labels) => {
  const basename = '가-صوت-$&-$$-{size}';
  const filename = `${basename}.gif`;
  const app = document.createElement('div');
  app.dataset.testid = 'app';
  document.body.appendChild(app);
  const dispose = mountResultPreviewHarness('gif', labels.locale, `${basename}.mp4`);
  try {
    const link = await vi.waitFor(() => {
      const rendered = document.querySelector<HTMLAnchorElement>(
        '[data-testid="download-result-button"][href]'
      );
      expect(rendered).not.toBeNull();
      return rendered;
    });
    expect(link?.download).toBe(filename);
    expect(link?.getAttribute('aria-label')).toBe(`${labels.downloadLabel} — ${filename}`);
    const regionLabel = link?.closest('section')?.getAttribute('aria-label');
    expect(regionLabel).toContain(`${labels.resultLabel} ${filename}`);
  } finally {
    dispose();
    document.querySelector('[data-testid="result-preview-harness"]')?.remove();
  }
});
