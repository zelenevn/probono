import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/db/**/*.test.ts'],
    environment: 'node',
    globalSetup: ['test/db/global-setup.ts'],
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
})
