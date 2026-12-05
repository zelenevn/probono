import { expect, test } from '@playwright/test'

// Lab and donor applications with the sample wallet. Local runs only: they need VITE_MOCKS=1
// (a fake wallet and a sample 202 answer); previews run on live data with real wallets.
const platform = process.env.PLATFORM_URL ?? 'http://localhost:5174'
test.skip(Boolean(process.env.PLATFORM_URL), 'needs the local sample-data platform')

test('a lab connects, signs and submits an application', async ({ page }) => {
  await page.goto(`${platform}/lab`)
  await page.getByRole('button', { name: 'Connect wallet' }).click()
  await expect(page.getByText('Connected as')).toBeVisible()
  // The nav shows the account; the agent account is prefilled with it but stays editable.
  await expect(
    page.getByRole('banner').getByRole('button', { name: /0\.0\.4823001/ }),
  ).toBeVisible()
  const agent = page.getByLabel('Agent account ID')
  await expect(agent).toHaveValue('0.0.4823001')

  await page.getByLabel('Lab name').fill('Halvorsen Genomics Lab')
  await page.getByLabel('Website').fill('https://halvorsen-lab.example.org')
  await page.getByLabel('Contact email').fill('compute@halvorsen-lab.example.org')
  await page.getByLabel('Requested name').fill('genomics-lab')
  await agent.fill('0.0.4823117')
  await page
    .getByLabel('Research description')
    .fill('We study inherited kidney disease with language models.')
  await page.getByRole('button', { name: 'Sign and submit' }).click()

  await expect(page.getByText('Application received')).toBeVisible()
  await expect(page.getByText('app_sample_0001')).toBeVisible()
  await page.getByText('What you signed').click()
  await expect(page.getByText('Requested name: genomics-lab.labs.probono.eth')).toBeVisible()
  await expect(page.getByText('Agent account: 0.0.4823117')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Copy application' })).toBeVisible()
})

test('a donor sees field errors, then applies', async ({ page }) => {
  await page.goto(`${platform}/donor/apply`)
  await page.getByRole('button', { name: 'Connect wallet' }).click()
  await page.getByRole('button', { name: 'Sign and submit' }).click()
  await expect(page.getByLabel('Donor or organisation name')).toBeFocused()

  await page.getByLabel('Donor or organisation name').fill('Northwind Science Fund')
  await page.getByLabel('Website').fill('https://northwind.example.org')
  await page.getByLabel('Contact email').fill('grants@northwind.example.org')
  await page.getByLabel('Requested name').fill('northwind')
  await page.getByLabel('Research fields of interest').fill('genomics, rare disease')
  await page.getByLabel('Intended budget (HBAR)').fill('2500')
  await page.getByRole('button', { name: 'Sign and submit' }).click()

  await expect(page.getByText('Application received')).toBeVisible()
  await page.getByText('What you signed').click()
  await expect(page.getByText('Role: donor')).toBeVisible()
  await expect(page.getByText('Requested name: northwind.donors.probono.eth')).toBeVisible()
})

test('the wallet menu disconnects', async ({ page }) => {
  await page.goto(`${platform}/donor/apply`)
  await page.getByRole('button', { name: 'Connect wallet' }).click()
  const account = page.getByRole('banner').getByRole('button', { name: /0\.0\.4823001/ })
  await account.click()
  await page.getByRole('banner').getByRole('button', { name: 'Disconnect' }).click()
  await expect(account).toBeHidden()
  await expect(page.getByRole('button', { name: 'Connect wallet' })).toBeEnabled()
})
