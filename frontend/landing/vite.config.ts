import { fileURLToPath } from 'node:url'
import { defineConfig, normalizePath, type Plugin } from 'vite'

// Static landing page: plain HTML and CSS, no JavaScript.
// %VITE_PLATFORM_URL% in index.html is replaced at build time.
// Dev only: index.html links ../styles and ../docs, which resolve to /styles/… and /docs/… in
// the browser but sit outside this Vite root. Serve them from frontend/ through /@fs/.
// Production builds resolve these paths without help.
const frontendDir = fileURLToPath(new URL('..', import.meta.url))
// Forward slashes with one leading slash, so Windows paths (C:\\…) work too.
const fsBase = `/@fs/${normalizePath(frontendDir).replace(/^\//, '')}`
const sharedAssets: Plugin = {
  name: 'probono-shared-assets',
  configureServer(server) {
    server.middlewares.use((req, _res, next) => {
      if (req.url && /^\/(styles|docs)\//.test(req.url)) req.url = `${fsBase}${req.url.slice(1)}`
      next()
    })
  },
}

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  envDir: fileURLToPath(new URL('..', import.meta.url)),
  publicDir: false,
  plugins: [sharedAssets],
  server: { port: 5173, strictPort: true, fs: { allow: [frontendDir] } },
  preview: { port: 5173, strictPort: true },
  build: { outDir: 'dist', emptyOutDir: true },
})
