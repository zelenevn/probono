import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'

// Static landing page: plain HTML and CSS, no JavaScript.
// %VITE_PLATFORM_URL% in index.html is replaced at build time.
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  envDir: fileURLToPath(new URL('..', import.meta.url)),
  publicDir: false,
  server: { port: 5173, strictPort: true },
  preview: { port: 5173, strictPort: true },
  build: { outDir: 'dist', emptyOutDir: true },
})
