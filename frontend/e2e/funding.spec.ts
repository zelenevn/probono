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

test('an open grant offers the wallet and an agent; a closed one points to open grants', async ({
  page,
}) => {
  await page.clock.setFixedTime(new Date('2025-12-05T12:00:00Z'))
  await page.goto(`${platform}/grants/0151`)
  await expect(page.getByRole('button', { name: 'Fund this grant' })).toBeVisible()
  await page.getByRole('link', { name: 'Fund through an agent' }).click()
  await expect(page).toHaveURL(/\/agents#start$/)
  await expect(page.getByRole('heading', { name: 'Start a donor agent' })).toBeVisible()

  await page.goto(`${platform}/grants/0142`)
  await expect(page.getByRole('heading', { name: /^Funding closed/ })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Fund this grant' })).toHaveCount(0)
  await page.getByRole('link', { name: 'Find an open grant' }).click()
  await expect(page).toHaveURL(/\/\?status=open$/)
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
    const checks = dialog.getByRole('list', { name: 'Grant checks' })
    await expect(checks.getByRole('listitem')).toHaveCount(4)
    await expect(dialog.getByText(/do not assess scientific merit/)).toBeVisible()
    // 0151 already has donors: no "first contribution" fee notice, and the amount starts at
    // what the wallet holds (0.50 USDC) rather than the 280 USDC the grant still needs.
    await expect(dialog.getByText(/opens the grant account to USDC/)).toHaveCount(0)
    await expect(dialog.getByLabel('Amount')).toHaveValue('0.50')

    await dialog.getByLabel('Amount').fill('0.1')
    await dialog.getByRole('button', { name: 'Review the transfer' }).click()
    const confirm = dialog.getByTestId('confirm-transaction')
    await expect(confirm.getByText('0.1 USDC')).toBeVisible()
    await expect(confirm.getByText('0151', { exact: true })).toBeVisible()
    await confirm.getByRole('button', { name: 'Sign in wallet' }).click()
    await expect(dialog.getByTestId('contribution-status')).toContainText(
      'Waiting for your gift to show',
    )
  })

  test('offers a quoted HBAR → USDC swap when USDC is short', async ({ page }) => {
    const dialog = page.getByRole('region', { name: 'Funding' })
    // The amount starts at what the wallet holds once its balance is read: wait for it, or the
    // default can land in the middle of typing.
    await expect(dialog.getByLabel('Amount')).toHaveValue('0.50')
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

test('old My contributions links open Your giving with the wallet’s gifts and refunds', async ({
  page,
}) => {
  await page.goto(`${platform}/donor/contributions`)
  await expect(page).toHaveURL(/\/donor$/)
  await expect(page.getByRole('heading', { level: 1, name: 'Your giving' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'How giving works' })).toBeVisible()
  await page.getByRole('button', { name: 'Connect a Hedera wallet' }).click()
  // The sample wallet gave to sample grants 0142 (closed, part refunded) and 0147.
  const gifts = page.getByRole('list', { name: 'Your gifts' })
  await expect(
    gifts.getByRole('link', { name: 'Variant effect prediction for rare kidney disease' }),
  ).toBeVisible({ timeout: 45_000 })
  await expect(gifts.getByText(/Unspent share returned/)).toBeVisible()
  await expect(gifts.getByRole('link', { name: 'Read the report' })).toBeVisible()
  // Its sample donor name is issued; its agent's activity is on /agents.
  await expect(page.getByRole('heading', { name: 'Your donor name' })).toBeVisible()
  await page.getByRole('link', { name: 'See its public activity' }).click()
  await expect(page).toHaveURL(/\/agents\?donor=northwind\.donors\.probono\.eth$/)
  await expect(page.getByRole('heading', { level: 1, name: 'Donor agents' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Start a donor agent' })).toBeVisible()
  await expect(page.getByText('claude --agent probono:donor')).toBeVisible()
  await expect(page.getByRole('banner').getByRole('link', { name: 'Agents' })).toHaveCount(0)
})

test.describe('after a gift, a wallet without a donor name', () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('probono.sample.donorName', 'none'))
  })

  test('is thanked and offered a donor name, reviewed by a person', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2025-12-05T12:00:00Z'))
    await page.goto(`${platform}/grants/0151`)
    await page.getByRole('button', { name: 'Fund this grant' }).click()
    await page.getByRole('button', { name: 'Connect a Hedera wallet' }).click()
    const dialog = page.getByRole('region', { name: 'Funding' })
    await expect(dialog.getByLabel('Amount')).toHaveValue('0.50')
    await dialog.getByLabel('Amount').fill('0.1')
    await dialog.getByRole('button', { name: 'Review the transfer' }).click()
    await dialog
      .getByTestId('confirm-transaction')
      .getByRole('button', { name: 'Sign in wallet' })
      .click()

    await expect(dialog.getByRole('heading', { name: 'Thank you' })).toBeVisible()
    await expect(dialog.getByText(/You sent 0\.10 USDC to Downscaled rainfall/)).toBeVisible()
    await expect(dialog.getByRole('link', { name: /Your transfer on HashScan/ })).toBeVisible()
    await expect(dialog.getByText(/returns your whole gift to 0\.0\.4823001/)).toBeVisible()
    await expect(dialog.getByText(/A person reviews every donor name/)).toBeVisible()
    await dialog.getByRole('link', { name: 'Get a donor name' }).click()

    await expect(page).toHaveURL(/\/donor\/apply\?from=grant&grant=0151$/)
    await expect(page.getByTestId('funded-grant')).toContainText(
      'You funded Downscaled rainfall projections for the Sahel',
    )
    await expect(page.getByLabel('Agent account ID')).toHaveValue('0.0.4823001')
    await page.getByLabel('Donor or organisation name').fill('Eastwind Fund')
    await page.getByLabel('Website').fill('https://eastwind.example.org')
    await page.getByLabel('Contact email').fill('give@eastwind.example.org')
    await page.getByLabel('Requested name').fill('eastwind')
    await page.getByRole('button', { name: 'Sign and submit' }).click()
    await expect(page.getByText('Application received')).toBeVisible()

    // In-app navigation: the sample API keeps the new application in memory until a reload.
    const banner = page.getByRole('banner')
    await banner.getByRole('button', { name: /0\.0\.4823001/ }).click()
    await banner.getByRole('link', { name: 'Your giving' }).click()
    const name = page.getByRole('region', { name: 'Your donor name' })
    await expect(name).toContainText('eastwind.donors.probono.eth')
    await expect(name).toContainText('Under review')
  })
})

test('failed checks keep funding closed', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2025-12-05T12:00:00Z'))
  await page.goto(`${platform}/grants/0163`)
  await page.getByRole('button', { name: 'Fund this grant' }).click()
  await expect(page.getByText(/Funding is disabled: Budget against the plan/)).toBeVisible()
  await expect(page.getByRole('button', { name: 'Review the transfer' })).toHaveCount(0)
})
