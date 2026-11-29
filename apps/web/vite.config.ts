import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

// `jsqr` (iOS QR fallback decoder) is an optional dependency: when it is absent the import is aliased to a stub
// that fails loudly at runtime, so the scanner falls back to manual entry instead of the build breaking.
const hasJsqr = (() => { try { createRequire(import.meta.url).resolve('jsqr'); return true; } catch { return false; } })();
export const jsqrAlias: Record<string, string> = hasJsqr ? {} : { jsqr: fileURLToPath(new URL('./src/lib/jsqrUnavailable.ts', import.meta.url)) };

export default defineConfig({
  plugins: [react()],
  resolve: { alias: jsqrAlias },
  server: {
    port: 5174,
    strictPort: true,
    proxy: {
      '/api': { target: 'http://127.0.0.1:4100', changeOrigin: true },
    },
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id: string) {
          if (!id.includes('node_modules')) return undefined;
          if (id.includes('recharts') || id.includes('d3-') || id.includes('victory-vendor')) return 'charts';
          if (id.includes('@zxing') || id.includes('jsqr') || id.includes('ts-custom-error')) return 'scanner';
          if (id.includes('react-router') || id.includes('react-dom') || /node_modules\/react\//.test(id)) return 'react';
          return 'vendor';
        },
      },
    },
  },
});
