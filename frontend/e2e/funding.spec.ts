import { expect, test } from '@playwright/test'

const platform = process.env.PLATFORM_URL ?? 'http://localhost:5174'

// Sample grants, mock wallet and mocked Mirror Node reads exist only with VITE_MOCKS=1.
test.skip(!!process.env.PLATFORM_URL, 'the funding dialog runs on sample data only')

test('the report hash is checked in the browser', async ({ page }) => {
  await page.goto(`${platform}/grants/0142#report`)
  const report = page.locator('#report')
  await report.getByRole('button', { name: 'Check the hash' }).click()
  await expect(report.getByText(/^Match: the .* bytes at this address/)).toBeVisible()
})

test.describe('funding an open grant', () => {
  // Sample grant 0151 raises funds until 2025-12-08; pin the clock before that.
  test.beforeEach(async ({ page }) => {
    await page.clock.setFixedTime(new Date('2025-12-05T12:00:00Z'))
    await page.goto(`${platform}/grants/0151`)
    await page.getByRole('button', { name: 'Fund this grant' }).click()
    // The mock wallet connects at once as a sample testnet account.
    await page.getByRole('button', { name: 'Connect a Hedera wallet' }).click()
  })

  test('shows the checks, then sends a USDC transfer with the grant as memo', async ({ page }) => {
    const dialog = page.getByRole('region', { name: 'Funding' })
    const checks = dialog.getByRole('list', { name: 'Request checks' })
    await expect(checks.getByRole('listitem')).toHaveCount(4)
    await expect(dialog.getByText(/do not assess scientific merit/)).toBeVisible()
    await expect(dialog.getByText(/opens the grant account to USDC/)).toBeVisible()

    await dialog.getByLabel('Amount').fill('0.1')
    await dialog.getByRole('button', { name: 'Review the transfer' }).click()
    const confirm = dialog.getByTestId('confirm-transaction')
    await expect(confirm.getByText('0.1 USDC')).toBeVisible()
    await expect(confirm.getByText('0151', { exact: true })).toBeVisible()
    await confirm.getByRole('button', { name: 'Sign in wallet' }).click()
    await expect(dialog.getByTestId('contribution-status')).toContainText(
      "Waiting for the grant's ledger",
    )
  })

  test('offers a quoted HBAR → USDC swap when USDC is short', async ({ page }) => {
    const dialog = page.getByRole('region', { name: 'Funding' })
    await dialog.getByLabel('Amount').fill('0.6')
    const swap = dialog.getByTestId('swap-step')
    await expect(swap.getByText(/created by the Probono team on testnet/)).toBeVisible()
    await swap.getByLabel('HBAR to swap').fill('5')
    await swap.getByRole('button', { name: 'Get a quote' }).click()
    const quote = swap.getByRole('definition').filter({ hasText: 'per HBAR' })
    await expect(quote).toHaveCount(2)
    await expect(swap.getByRole('button', { name: 'Swap in wallet' })).toBeVisible()
  })
})

test('My contributions lists the wallet account’s transfers or its empty state', async ({
  page,
}) => {
  await page.goto(`${platform}/donor/contributions`)
  await expect(page.getByRole('heading', { level: 1, name: 'My contributions' })).toBeVisible()
  await page.getByRole('button', { name: 'Connect a Hedera wallet' }).click()
  // Live grants are read from the Mirror Node; the sample wallet has given to none of them.
  await expect(
    page.getByRole('heading', { name: 'No contributions from this account yet' }),
  ).toBeVisible({ timeout: 45_000 })
})

test('failed checks keep funding closed', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2025-12-05T12:00:00Z'))
  await page.goto(`${platform}/grants/0163`)
  await page.getByRole('button', { name: 'Fund this grant' }).click()
  await expect(page.getByText(/Funding is disabled: Budget against the plan/)).toBeVisible()
  await expect(page.getByRole('button', { name: 'Review the transfer' })).toHaveCount(0)
})
