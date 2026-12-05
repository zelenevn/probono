import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/db/**/*.test.ts'],
    environment: 'node',
    globalSetup: ['test/db/postgres-container.ts'],
    testTimeout: 60_000,
    hookTimeout: 120_000,
    fileParallelism: false,
  },
})
