import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import {
  isolateWalletDeps,
  minifyHtml,
  productionBuild,
  sharedAssets,
} from '../vite.shared.config.ts'

const frontendDir = fileURLToPath(new URL('..', import.meta.url))
// The shared network config (Mirror Node URL, topic and token IDs), imported as JSON.
const sharedConfigDir = fileURLToPath(new URL('../../packages/shared/config', import.meta.url))

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  envDir: frontendDir,
  plugins: [react(), sharedAssets(frontendDir), minifyHtml(), isolateWalletDeps()],
  // Pre-bundle every dependency the lazy screens use, so the dev server never re-optimizes and
  // reloads mid-visit (which broke lazy imports in CI when tests ran in parallel).
  optimizeDeps: {
    include: [
      'react',
      'react-dom/client',
      'react-router',
      '@tanstack/react-query',
      'zod',
      'viem',
      'viem/chains',
      'viem/ens',
      'msw',
      'msw/browser',
    ],
  },
  server: {
    port: 5174,
    strictPort: true,
    // Shared styles and brand assets live one level up, in frontend/; the network config in
    // packages/shared/config.
    fs: { allow: [frontendDir, sharedConfigDir] },
  },
  preview: { port: 5174, strictPort: true },
  build: productionBuild,
})
