import { expect, test } from '@playwright/test'

const landing = process.env.LANDING_URL ?? 'http://localhost:5173'
const platform = process.env.PLATFORM_URL ?? 'http://localhost:5174'
// Sample grant locally; set GRANT_ID to a live grant for preview runs.
const grantId = process.env.GRANT_ID ?? '0142'

test('landing links to the platform', async ({ page }) => {
  await page.goto(landing)
  await page.getByRole('main').getByRole('link', { name: 'Open the platform' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Grants' })).toBeVisible()
})

test('a direct grant URL survives a reload', async ({ page }) => {
  await page.goto(`${platform}/grants/${grantId}`)
  await expect(page.getByRole('heading', { name: 'Payments' })).toBeVisible()
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Payments' })).toBeVisible()
})

test('the grant page shows the report section', async ({ page }) => {
  await page.goto(`${platform}/grants/${grantId}`)
  await expect(page.getByRole('heading', { name: 'Report' })).toBeVisible()
})
