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

test('the landing has a way in for donors, labs and providers', async ({ page }) => {
  await page.goto(landing)
  const start = page.getByRole('region', { name: 'Pick your part' })
  await expect(start.getByRole('link', { name: 'Browse grants' })).toHaveAttribute(
    'href',
    `${platform}/`,
  )
  await expect(start.getByRole('link', { name: 'Apply as a provider' })).toHaveAttribute(
    'href',
    `${platform}/providers/apply`,
  )
  await start.getByRole('link', { name: 'Apply as a lab' }).click()
  await expect(page).toHaveURL(`${platform}/lab`)
  await expect(page.getByRole('list', { name: 'Your progress' })).toBeVisible()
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

test('the grant report link downloads the report', async ({ page }) => {
  // The landing page links to live pages only, so this opens the grant's report directly.
  await page.goto(`${platform}/grants/${grantId}#report`)
  const report = page.locator('#report')
  await expect(report).toBeVisible()
  const link = report.getByRole('link', { name: /^Open report/ })
  const href = await link.getAttribute('href')
  expect(href).toBeTruthy()
  const res = await page.request.get(new URL(href ?? '', page.url()).href)
  expect(res.status()).toBe(200)
  expect(res.headers()['content-type']).toMatch(/^application\/pdf/)
})

test('the payments page shows live payments or its empty state', async ({ page }) => {
  await page.goto(`${platform}/payments`)
  await expect(page.getByRole('heading', { level: 1, name: 'Payments' })).toBeVisible()
  // Live Mirror Node and ENS reads, also with sample data on.
  const row = page
    .getByRole('table', { name: /USDC payments/ })
    .getByRole('row')
    .nth(1)
  const empty = page.getByRole('heading', { name: /No payments yet|No provider accounts/ })
  await expect(row.or(empty)).toBeVisible({ timeout: 30_000 })
})

test('the payments page keeps its tab and filter in the URL', async ({ page }) => {
  await page.goto(`${platform}/payments`)
  const payments = page.getByRole('tab', { name: /^Payments/ })
  const receipts = page.getByRole('tab', { name: /^Receipts/ })
  await expect(payments).toHaveAttribute('aria-selected', 'true', { timeout: 30_000 })

  // Arrow keys move between the tabs and select them; the tab lands in the URL.
  await payments.focus()
  await page.keyboard.press('ArrowRight')
  await expect(receipts).toHaveAttribute('aria-selected', 'true')
  await expect(receipts).toBeFocused()
  await expect(page).toHaveURL(/[?&]tab=receipts/)
  await page.reload()
  await expect(receipts).toHaveAttribute('aria-selected', 'true', { timeout: 30_000 })
  await receipts.focus()
  await page.keyboard.press('Home')
  await expect(payments).toHaveAttribute('aria-selected', 'true')
  await expect(page).not.toHaveURL(/tab=/)

  // With payments listed, a status filter goes into the URL too.
  const unmatched = page.getByRole('button', { name: /^Unmatched \d+$/ })
  if (await unmatched.isVisible()) {
    await unmatched.click()
    await expect(unmatched).toHaveAttribute('aria-pressed', 'true')
    await expect(page).toHaveURL(/[?&]status=unmatched/)
  }
})

test('a sample decision renders its verdict', async ({ page }) => {
  // dec-0031 is sample data: the local suite runs with VITE_MOCKS=1.
  test.skip(!!process.env.PLATFORM_URL, 'sample decisions exist only with VITE_MOCKS=1')
  await page.goto(`${platform}/decisions/dec-0031`)
  const verdict = page.getByRole('region', { name: 'Verdict' })
  await expect(verdict).toBeVisible()
  await expect(verdict.getByText('Approved', { exact: true })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Swap transaction on HashScan' })).toBeVisible()
})
