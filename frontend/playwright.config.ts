import { defineConfig, devices } from '@playwright/test'

// Smoke suite: landing → platform, a direct grant URL after reload, the report download.
// Runs against preview URLs when LANDING_URL and PLATFORM_URL are set,
// otherwise against local dev servers with sample data.
const landingURL = process.env.LANDING_URL ?? 'http://localhost:5173'
const platformURL = process.env.PLATFORM_URL ?? 'http://localhost:5174'
const local = !process.env.PLATFORM_URL

export default defineConfig({
  testDir: 'e2e',
  // CI starts Vite's dev server cold: the first visit to a screen compiles its chunk (viem for
  // /payments and /providers), which can take well over the default 5 s on a runner.
  expect: { timeout: 20_000 },
  timeout: 60_000,
  use: { trace: 'retain-on-failure', navigationTimeout: 30_000 },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'] } },
    { name: 'mobile', use: { ...devices['Pixel 7'] } },
  ],
  metadata: { landingURL, platformURL },
  webServer: local
    ? [
        { command: 'npm run dev:landing', url: landingURL, reuseExistingServer: true },
        {
          // env instead of a VAR=1 prefix, which cmd.exe on Windows does not understand.
          command: 'npm run dev:platform',
          env: { VITE_MOCKS: '1' },
          url: platformURL,
          reuseExistingServer: true,
        },
      ]
    : undefined,
})
