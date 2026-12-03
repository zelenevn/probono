import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['platform/src/**/*.test.ts'],
    environment: 'node',
  },
})
