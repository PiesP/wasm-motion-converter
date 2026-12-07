import { lazyPlugins, type UserConfig } from 'vite-plus';

import { nativeSolidTemplatesPlugin } from '../plugins/native-solid-templates.ts';

export function browserAppManualChunk(id: string): string | undefined {
  if (id === '\0vite/preload-helper.js') {
    return 'preload-helper';
  }
  return undefined;
}

const browserAppPreset: UserConfig = {
  plugins:
    lazyPlugins(async () => {
      const { default: solid } = await import('vite-plugin-solid');
      const { default: tailwindcss } = await import('@tailwindcss/vite');
      return [solid(), nativeSolidTemplatesPlugin(), tailwindcss()];
    }) ?? [],

  server: {
    headers: {
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cross-Origin-Opener-Policy': 'same-origin',
    },
  },

  preview: {
    headers: {
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cross-Origin-Opener-Policy': 'same-origin',
    },
  },

  optimizeDeps: {
    include: ['mediabunny'],
  },

  build: {
    target: 'esnext',
    chunkSizeWarningLimit: 1000,
    cssCodeSplit: true,
    sourcemap: false,
    rolldownOptions: {
      output: {
        format: 'es',
        entryFileNames: 'assets/[name].[hash].js',
        chunkFileNames: 'assets/[name].[hash].js',
        assetFileNames: 'assets/[name].[hash].[ext]',
        preserveModules: false,
        exports: 'auto',
        manualChunks: browserAppManualChunk,
      },
      onwarn(
        warning: { code?: string; message: string },
        defaultHandler: (w: { code?: string; message: string }) => void
      ) {
        if (warning.code === 'MODULE_LEVEL_DIRECTIVE') return;
        defaultHandler(warning);
      },
    },
  },
};

export default browserAppPreset;
