import { expect, type Page, test } from '@playwright/test'
import { hold, release } from './sample'

// The lab workspace with the sample wallet, web runner, signer and platform API (VITE_MOCKS=1).
// Local runs only: previews run on live services with real wallets.
const platform = process.env.PLATFORM_URL ?? 'http://localhost:5174'
test.skip(Boolean(process.env.PLATFORM_URL), 'needs the local sample-data platform')

test.beforeEach(async ({ page }) => {
  await page.goto(`${platform}/lab/workspace`)
  await expect(page.getByRole('heading', { name: 'Run a grant in the browser' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'How the workspace works' })).toBeVisible()
  await page.getByRole('main').getByRole('button', { name: 'Connect wallet' }).click()
  await expect(page.getByTestId('lab-check')).toContainText('genomics-lab.labs.probono.eth')
  // While the wallet is open, the button says so, is disabled and keeps its focus.
  await hold(page, 'wallet')
  await page.getByRole('button', { name: 'Sign in with wallet' }).click()
  const waiting = page.getByRole('button', { name: 'Confirm in your wallet…' })
  await expect(waiting).toHaveAttribute('aria-busy', 'true')
  await expect(waiting).toBeDisabled()
  await expect(waiting).toBeFocused()
  await release(page)
  await expect(page.getByText(/Signed in until/)).toBeVisible()
})

const switcher = (page: Page) => page.getByRole('button', { name: /^Your grants \(\d+\)/ })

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

  // The new grant is open, and the switcher counts it with the two sample grants.
  await expect(switcher(page)).toContainText('Your grants (3)')
  await expect(switcher(page)).toContainText('PKD1 variant literature sweep')
  await page.getByRole('button', { name: 'Sign and upload the specification' }).click()

  const confirm = page.getByTestId('confirm-transaction')
  await expect(confirm).toContainText('Grant request for grant-')
  await expect(confirm).toContainText('0.0.11726411')
  await page.getByRole('button', { name: 'Publish the request' }).click()
  // Once sent, the signing card gives way to the grant's funding.
  await expect(page.getByTestId('signer-state')).toHaveAttribute('data-state', 'open')
  await expect(page.getByRole('tab', { name: 'Funding' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('link', { name: /\/grants\/grant-/ })).toBeVisible()
})

test('the grant title switches grants, by pointer and by keyboard', async ({ page }) => {
  const button = switcher(page)
  await expect(button).toContainText('Your grants (2)')
  await expect(button).toContainText('Variant effect summaries for PKD1')
  await expect(button).toHaveAttribute('aria-haspopup', 'listbox')
  await expect(button).toHaveAttribute('aria-expanded', 'false')

  await button.click()
  await expect(button).toHaveAttribute('aria-expanded', 'true')
  const list = page.getByRole('listbox', { name: 'Your grants (2)' })
  await expect(list.getByRole('option', { selected: true })).toContainText('Variant effect')
  await list.getByRole('option', { name: /CFTR folding variants/ }).click()
  await expect(list).toBeHidden()
  await expect(button).toContainText('CFTR folding variants: literature screen')
  await expect(page.getByTestId('signer-state')).toHaveAttribute('data-state', 'closed')

  // Keyboard: the arrows open the list and move, Enter picks, Escape closes; focus comes back.
  await button.focus()
  await page.keyboard.press('ArrowDown')
  await expect(list).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(list).toBeHidden()
  await expect(button).toBeFocused()
  await page.keyboard.press('Enter')
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('Enter')
  await expect(button).toBeFocused()
  await expect(button).toContainText('Variant effect summaries for PKD1')
  await expect(page.getByTestId('signer-state')).toHaveAttribute('data-state', 'active')
})

test('an active grant pays a call, then publishes its result and closes', async ({ page }) => {
  await switcher(page).click()
  await page.getByRole('option', { name: /Variant effect summaries for PKD1/ }).click()
  await expect(page.getByTestId('signer-state')).toHaveAttribute('data-state', 'active')
  await expect(page.getByRole('tab', { name: /Calls/ })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('remaining')).toContainText('0.1055 USDC')

  await page.getByLabel('Prompt').fill('List the PKD1 exon 15 variants with functional evidence.')
  // While the model answers, the button says so, keeps its width and is disabled.
  const run = page.getByRole('button', { name: 'Run the call' })
  const idle = await run.boundingBox()
  await hold(page, 'runner')
  await run.click()
  const waiting = page.getByRole('button', { name: 'Waiting for the model…' })
  await expect(waiting).toHaveAttribute('aria-busy', 'true')
  await expect(waiting).toBeDisabled()
  expect((await waiting.boundingBox())?.width).toBeCloseTo(idle?.width ?? 0, 0)
  await release(page)
  await expect(page.getByTestId('call-answer')).toContainText('Sample answer from llama-3.3-70b')
  await expect(page.getByTestId('remaining')).toContainText('0.103 USDC')

  await page.getByRole('button', { name: 'Go to the result' }).click()
  await page.getByRole('button', { name: 'Prepare the report' }).click()
  await page.getByRole('button', { name: 'Sign and upload the report' }).click()
  await page.getByRole('button', { name: 'Publish the result' }).click()
  await expect(page.getByText(/Closed\. Spent/)).toBeVisible({ timeout: 30_000 })
})
