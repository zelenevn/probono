import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/network/**/*.test.ts'],
    environment: 'node',
    testTimeout: 400_000,
    hookTimeout: 120_000,
    fileParallelism: false,
  },
})
