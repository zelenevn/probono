import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import { minifyHtml, productionBuild, sharedAssets } from '../vite.shared.config.ts'

// Static landing page: plain HTML and CSS, plus liveGrants.ts, which swaps the example grant
// cards for live ones when the indexer answers.
// %VITE_PLATFORM_URL% in index.html is replaced at build time.
const frontendDir = fileURLToPath(new URL('..', import.meta.url))

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  envDir: frontendDir,
  publicDir: 'public',
  plugins: [sharedAssets(frontendDir), minifyHtml()],
  server: { port: 5173, strictPort: true, fs: { allow: [frontendDir] } },
  preview: { port: 5173, strictPort: true },
  build: productionBuild,
})
