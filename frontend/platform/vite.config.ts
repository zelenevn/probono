import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { minifyHtml, productionBuild, sharedAssets } from '../vite.shared.config.ts'

const frontendDir = fileURLToPath(new URL('..', import.meta.url))

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  envDir: frontendDir,
  plugins: [react(), sharedAssets(frontendDir), minifyHtml()],
  server: {
    port: 5174,
    strictPort: true,
    // Shared styles and brand assets live one level up, in frontend/.
    fs: { allow: [frontendDir] },
  },
  preview: { port: 5174, strictPort: true },
  build: productionBuild,
})
