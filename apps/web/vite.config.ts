/// <reference types="vitest/config" />
import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

/**
 * One config for both vite and vitest.
 *
 * Kept as a single file deliberately: with a separate vitest.config.ts importing
 * `defineConfig` from 'vitest/config', the two files resolve different peer-suffixed copies
 * of vite in the pnpm store and the vue plugin stops type-matching its own host.
 *
 * The dev server proxies /api to the harness API so the browser only ever talks to its own
 * origin — which is why no CORS configuration was added to packages/api: there is no
 * cross-origin request to allow. 127.0.0.1 rather than localhost, because the API binds to
 * 127.0.0.1 by constant and localhost resolves to ::1 first on some machines.
 */
export default defineConfig({
  plugins: [vue()],
  server: {
    host: '127.0.0.1',
    proxy: {
      '/api': {
        target: process.env.HARNESS_URL ?? 'http://127.0.0.1:3017',
        changeOrigin: false,
        rewrite: (path) => path.replace(/^\/api/, ''),
      },
    },
  },
  test: {
    globals: true,
    // The view tests mount real components, so these need a DOM. Every other package is node.
    environment: 'jsdom',
    passWithNoTests: true,
  },
});
