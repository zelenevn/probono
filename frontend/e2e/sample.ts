import type { Page } from '@playwright/test'

// The sample wallet and web runner answer at once (VITE_MOCKS=1), so a wait is never on screen.
// Hold one open to check the page while it waits, then release it (platform/src/mocks/hold.ts).

export const hold = (page: Page, what: 'wallet' | 'runner') =>
  page.evaluate((w) => {
    window.__probonoHold = { ...window.__probonoHold, [w]: true }
  }, what)

export const release = (page: Page) =>
  page.evaluate(() => {
    window.__probonoHold = undefined
    window.dispatchEvent(new Event('probono:release'))
  })
