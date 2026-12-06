import { expect, type Page, test } from '@playwright/test'

// /connect/:code with the sample wallet and the sample pairings (features/connect/mocks.ts).
// Local runs only: they need VITE_MOCKS=1; previews run on live data.
const platform = process.env.PLATFORM_URL ?? 'http://localhost:5174'
test.skip(Boolean(process.env.PLATFORM_URL), 'needs the local sample-data platform')

const step = (page: Page, name: string) =>
  page.getByRole('listitem').filter({ has: page.getByRole('heading', { level: 2, name }) })

async function checkAndConnect(page: Page, code: string) {
  await page.goto(`${platform}/connect/${code}`)
  await expect(page.getByTestId('fingerprint')).toHaveText('6668-7aad-f862-bd77')
  await page.getByRole('checkbox', { name: /my terminal shows the same fingerprint/ }).check()
  // The sample wallet session survives navigations; connect only when it is not there yet.
  const wallet = step(page, 'Your wallet')
  const connect = wallet.getByRole('button', { name: 'Connect wallet' })
  const connected = wallet.getByText('Connected as 0.0.4823001.')
  await expect(connect.or(connected)).toBeVisible()
  if (await connect.isVisible()) await connect.click()
  await expect(connected).toBeVisible()
}

test('a lab creates its agent account, applies for the name, and a reload keeps the place', async ({
  page,
}) => {
  await checkAndConnect(page, '7f3k-q2xm')

  // What the wallet signs, before it signs: a 1-of-2 key, the starting balance and the memo.
  const confirm = page.getByTestId('confirm-transaction')
  await expect(confirm).toContainText('Create an account')
  await expect(confirm).toContainText('Any one of Agent')
  await expect(confirm).toContainText('3 HBAR')
  await expect(confirm).toContainText('probono:agent:lab')
  await page.getByLabel('Starting balance').fill('25')
  await expect(page.getByText('Choose between 1 and 20 HBAR.')).toBeVisible()
  await expect(confirm).toHaveCount(0)
  await page.getByLabel('Starting balance').fill('4')
  await expect(confirm).toContainText('4 HBAR')
  await page.getByRole('button', { name: 'Create the account' }).click()

  // The service accepted the account: the application opens with it filled in.
  await expect(step(page, 'Create the agent’s account')).toContainText('Created 0.0.4829117')
  await expect(step(page, 'Hand it to the agent')).toContainText('The agent has its account')
  const apply = step(page, 'Apply for the agent’s name')
  await expect(apply.getByText('0.0.4829117')).toBeVisible()
  await expect(page.getByLabel('Agent account ID')).toHaveCount(0)

  // A reload continues at the application (the wallet session is restored).
  await page.reload()
  await expect(step(page, 'Apply for the agent’s name').getByLabel('Lab name')).toBeVisible()

  await page.getByLabel('Lab name').fill('Agent Test Lab')
  await page.getByLabel('Website').fill('https://agent-lab.example.org')
  await page.getByLabel('Contact email').fill('lab@agent-lab.example.org')
  await page.getByLabel('Requested name').fill('agent-lab')
  await page.getByLabel('Research description').fill('Protein folding runs by an agent.')
  await page.getByRole('button', { name: 'Sign and submit' }).click()

  const done = step(page, 'Done')
  await expect(done).toContainText('You can go back to the terminal now')
  await expect(done).toContainText('agent-lab.labs.probono.eth')
  await expect(done.getByRole('link', { name: 'owner page' })).toHaveAttribute(
    'href',
    '/owner?account=0.0.4829117',
  )

  // The pairing survives a reload (the sample applications themselves live in memory only).
  await page.reload()
  await expect(step(page, 'Done')).toContainText('You can go back to the terminal now')
})

test('a donor agent gets its account; the name comes after a first gift', async ({ page }) => {
  await checkAndConnect(page, 'D2NR-7F3K')
  await expect(page.getByTestId('confirm-transaction')).toContainText('12 HBAR')
  await page.getByRole('button', { name: 'Create the account' }).click()
  const done = step(page, 'Done')
  await expect(done).toContainText('You can go back to the terminal now')
  await expect(done).toContainText('needs a donor name before it can give')
  await expect(page.getByRole('heading', { name: 'Apply for the agent’s name' })).toHaveCount(0)
})

test('expired, unknown and malformed codes say to ask the agent again', async ({ page }) => {
  await page.goto(`${platform}/connect/XPRD-7F3K`)
  await expect(page.getByRole('heading', { level: 1, name: 'This code has expired' })).toBeVisible()
  await page.goto(`${platform}/connect/ZZZZ-7F3K`)
  await expect(
    page.getByRole('heading', { level: 1, name: 'No connection with this code' }),
  ).toBeVisible()
  await page.goto(`${platform}/connect/not-a-code`)
  await expect(
    page.getByRole('heading', { level: 1, name: 'This is not a connection code' }),
  ).toBeVisible()
  await expect(page.getByText('Ask your agent to connect again').first()).toBeVisible()
})

test('a code about to expire, one used by another wallet, and a refused account', async ({
  page,
}) => {
  await checkAndConnect(page, 'LATE-7F3K')
  await expect(page.getByText('expires in less than three minutes')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Create the account' })).toHaveCount(0)

  await page.goto(`${platform}/connect/USED-7F3K`)
  await expect(page.getByTestId('used-elsewhere')).toContainText('0.0.4900777')
  await expect(page.getByText('Switch to the owner’s account')).toBeVisible()

  await checkAndConnect(page, 'MSMT-7F3K')
  await page.getByRole('button', { name: 'Create the account' }).click()
  const attach = step(page, 'Hand it to the agent')
  await expect(attach).toContainText('The service did not accept the account')
  await expect(attach.getByRole('link', { name: 'owner page' })).toHaveAttribute(
    'href',
    '/owner?account=0.0.4829117',
  )
})
