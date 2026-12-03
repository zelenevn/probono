import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

// Dev only: index.html links ../styles and ../docs, which resolve to /styles/… and /docs/… in
// the browser but sit outside this Vite root. Serve them from frontend/ through /@fs/.
// Production builds resolve these paths without help.
const frontendDir = fileURLToPath(new URL('..', import.meta.url))
const sharedAssets: Plugin = {
  name: 'probono-shared-assets',
  configureServer(server) {
    server.middlewares.use((req, _res, next) => {
      if (req.url && /^\/(styles|docs)\//.test(req.url))
        req.url = `/@fs${frontendDir}${req.url.slice(1)}`
      next()
    })
  },
}

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  envDir: fileURLToPath(new URL('..', import.meta.url)),
  plugins: [react(), sharedAssets],
  server: {
    port: 5174,
    strictPort: true,
    // Shared styles and brand assets live one level up, in frontend/.
    fs: { allow: [fileURLToPath(new URL('..', import.meta.url))] },
  },
  preview: { port: 5174, strictPort: true },
  build: { outDir: 'dist', emptyOutDir: true },
})
