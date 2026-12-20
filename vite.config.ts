import { defineConfig } from 'vite';

// Static frontend. In dev, /api is proxied to a backend if API_PROXY_TARGET is set.
export default defineConfig({
  appType: 'spa',
  publicDir: 'public',
  define: { global: 'globalThis' },
  build: { outDir: 'dist', emptyOutDir: true, sourcemap: false, target: 'es2022' },
  server: {
    proxy: process.env.API_PROXY_TARGET ? { '/api': { target: process.env.API_PROXY_TARGET, changeOrigin: true } } : undefined,
  },
  preview: {
    proxy: process.env.API_PROXY_TARGET ? { '/api': { target: process.env.API_PROXY_TARGET, changeOrigin: true } } : undefined,
  },
});
