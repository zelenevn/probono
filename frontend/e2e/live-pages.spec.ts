import { expect, test } from '@playwright/test'

// /agents, /labs/:ensName and /owner with sample data. Local runs only: the sample donor's feed
// messages, the sample grants, the policy signer and the sample accounts' Mirror Node reads are
// answered by MSW (VITE_MOCKS=1); everything else is read live.
const platform = process.env.PLATFORM_URL ?? 'http://localhost:5174'
test.skip(Boolean(process.env.PLATFORM_URL), 'needs the local sample-data platform')

test('the agents page shows funded grants with five checks and the agent balances', async ({
  page,
}) => {
  await page.goto(`${platform}/agents`)
  await expect(page.getByRole('heading', { name: 'Grants this agent funded' })).toBeVisible()
  const checks = page.getByRole('list', { name: /^Checks for grant/ }).first()
  await expect(checks.getByRole('listitem')).toHaveCount(5)
  // One sample message names the donor from another account: counted, not shown.
  await expect(page.getByText(/posted from another account/)).toBeVisible()
  const agent = page.getByRole('region', { name: 'Fund your agent' })
  await expect(agent.getByText('1,240.50 HBAR')).toBeVisible()
  await expect(agent.getByText(/Top up your agent's account with HBAR/)).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Swap limits in force' })).toBeVisible()
})

test('the lab page shows grants with signer figures and calls per provider', async ({ page }) => {
  await page.goto(`${platform}/labs/genomics-lab.labs.probono.eth`)
  await expect(page.getByRole('heading', { level: 1, name: 'Lab usage' })).toBeVisible()
  const grants = page.getByRole('table', { name: /Grants, amounts in USDC/ })
  await expect(grants.getByRole('link', { name: /^0142 ·/ })).toBeVisible({ timeout: 45_000 })
  await expect(page.getByText(/llama-3\.3-70b/).first()).toBeVisible()
  // 0163 is not a grant the sample signer opened: its figures come from the feed.
  await expect(grants.getByText(/balance and calls not available/)).toBeVisible()
})

test('the owner sees the agent balances and confirms a withdrawal before signing', async ({
  page,
}) => {
  await page.goto(`${platform}/owner?account=0.0.4790321`)
  await page.getByRole('main').getByRole('button', { name: 'Connect wallet' }).click()
  await page.getByRole('button', { name: 'Withdraw all' }).click()
  const confirm = page.getByTestId('confirm-transaction')
  await expect(confirm.getByText('0.0.4790321')).toBeVisible()
  await expect(confirm.getByText('30.12 USDC')).toBeVisible()
  await confirm.getByRole('button', { name: 'Sign in wallet' }).click()
  await expect(confirm.getByText(/^Sent:/)).toBeVisible()
})
