import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { jsqrAlias } from './vite.config';


export default defineConfig({
  plugins: [react()],
  resolve: { alias: jsqrAlias },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
    css: false,
    include: ['src/**/*.test.{ts,tsx}'],
  },
});
