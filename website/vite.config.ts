// Builds the launchpad bridge (website/src/launchpad.ts) into dist/launchpad.js next to the copied website files.
import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  publicDir: false,
  define: { global: 'globalThis', __LOOKUP_TABLE__: JSON.stringify((process.env.VITE_LOOKUP_TABLE ?? '').trim()) },
  build: {
    outDir: fileURLToPath(new URL('../dist', import.meta.url)), emptyOutDir: false, sourcemap: false, target: 'es2022', copyPublicDir: false,
    lib: { entry: fileURLToPath(new URL('./src/launchpad.ts', import.meta.url)), formats: ['es'], fileName: () => 'launchpad.js' },
  },
});
