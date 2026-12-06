import { expect, test } from '@playwright/test'

// The lab workspace with the sample wallet, web runner, signer and platform API (VITE_MOCKS=1).
// Local runs only: previews run on live services with real wallets.
const platform = process.env.PLATFORM_URL ?? 'http://localhost:5174'
test.skip(Boolean(process.env.PLATFORM_URL), 'needs the local sample-data platform')

test.beforeEach(async ({ page }) => {
  await page.goto(`${platform}/lab/workspace`)
  await expect(page.getByRole('heading', { name: 'Run a grant in the browser' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'How the web runner works' })).toBeVisible()
  await page.getByRole('main').getByRole('button', { name: 'Connect wallet' }).click()
  await expect(page.getByTestId('lab-check')).toContainText('genomics-lab.labs.probono.eth')
  await page.getByRole('button', { name: 'Sign in with wallet' }).click()
  await expect(page.getByText(/Signed in until/)).toBeVisible()
})

test('a lab signs in, opens a grant, uploads the spec and publishes the request', async ({
  page,
}) => {
  await page.getByRole('button', { name: 'New grant' }).click()
  await page.getByLabel('Title').fill('PKD1 variant literature sweep')
  await page.getByLabel('Specification').fill('# Aim\n\nSummarise PKD1 variant papers.')
  await page.getByLabel('Provider 1').selectOption('open-models.providers.probono.eth')
  await page.getByLabel('Model 1').selectOption('llama-3.3-70b')
  await page.getByLabel('Calls 1').fill('10')
  // 10 calls × 0.0025 USDC from the sample quote.
  await expect(page.getByTestId('budget')).toContainText('0.025 USDC')
  await page.getByRole('button', { name: 'Open the grant' }).click()

  await expect(page.getByRole('combobox', { name: 'Grant', exact: true })).toHaveValue(/^grant-/)
  await expect(
    page.getByRole('combobox', { name: 'Grant', exact: true }).locator('option:checked'),
  ).toHaveText('PKD1 variant literature sweep')
  await page.getByRole('button', { name: 'Sign and upload the specification' }).click()

  const confirm = page.getByTestId('confirm-transaction')
  await expect(confirm).toContainText('grant.request for grant-')
  await expect(confirm).toContainText('0.0.11726411')
  await page.getByRole('button', { name: 'Publish the request' }).click()
  // Once sent, the signing card gives way to the grant's funding.
  await expect(page.getByTestId('signer-state')).toHaveAttribute('data-state', 'open')
  await expect(page.getByRole('tab', { name: 'Funding' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('link', { name: /\/grants\/grant-/ })).toBeVisible()
})

test('an active grant pays a call, then publishes its result and closes', async ({ page }) => {
  await page
    .getByRole('combobox', { name: 'Grant', exact: true })
    .selectOption({ label: 'Variant effect summaries for PKD1' })
  await expect(page.getByTestId('signer-state')).toHaveAttribute('data-state', 'active')
  await expect(page.getByRole('tab', { name: /Calls/ })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('remaining')).toContainText('0.1055 USDC')

  await page.getByLabel('Prompt').fill('List the PKD1 exon 15 variants with functional evidence.')
  await page.getByRole('button', { name: 'Run the call' }).click()
  await expect(page.getByTestId('call-answer')).toContainText('Sample answer from llama-3.3-70b')
  await expect(page.getByTestId('remaining')).toContainText('0.103 USDC')

  await page.getByRole('button', { name: 'Go to the result' }).click()
  await page.getByRole('button', { name: 'Prepare the report' }).click()
  await page.getByRole('button', { name: 'Sign and upload the report' }).click()
  await page.getByRole('button', { name: 'Publish the result' }).click()
  await expect(page.getByText(/Closed by the signer/)).toBeVisible({ timeout: 30_000 })
})
