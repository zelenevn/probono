import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['platform/src/**/*.test.ts', 'platform/worker/**/*.test.ts', 'landing/**/*.test.ts'],
    environment: 'node',
  },
})
