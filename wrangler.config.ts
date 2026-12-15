import { defineWranglerConfig } from 'wrangler/experimental-config';

export default defineWranglerConfig({
  assetsDirectory: './dist',
  // Static assets have no Worker bindings to type.
  types: { generate: false },
});
