import { defineConfig } from 'cf/config';

// Pages build variables stay in wrangler.toml. This static site has no runtime bindings.
export default defineConfig({
  worker: {
    name: 'dropconvert',
    compatibilityDate: '2026-06-15',
    assets: { notFoundHandling: '404-page' },
  },
});
