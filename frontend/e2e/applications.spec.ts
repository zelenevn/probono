import { expect, test } from '@playwright/test'
import { hold, release } from './sample'

// Lab, donor and provider applications with the sample wallet. Local runs only: they need
// VITE_MOCKS=1 (a fake wallet and sample platform API answers); previews run on live data.
// The sample wallet already holds an issued lab name, an issued donor name and a provider name
// under review (features/applications/mocks.ts).
const platform = process.env.PLATFORM_URL ?? 'http://localhost:5174'
test.skip(Boolean(process.env.PLATFORM_URL), 'needs the local sample-data platform')

test('a lab applies, follows the status and sees both ways to work', async ({ page }) => {
  await page.goto(`${platform}/lab`)
  await expect(page.getByText(/Already have a lab name\?/)).toBeVisible()
  await page.getByRole('main').getByRole('button', { name: 'Connect wallet' }).click()

  // The sample wallet's lab name points to its own account: /lab opens the workspace, and the
  // name page is one link away.
  await expect(page.getByTestId('lab-check')).toContainText('genomics-lab.labs.probono.eth')
  await page.getByRole('link', { name: 'Name and agent setup' }).click()
  await expect(page).toHaveURL(/\/lab\/name$/)

  // The issued sample name leads the page, every step of the progress done, with the two ways
  // to work as tabs.
  const progress = page.getByRole('list', { name: 'Your progress' })
  await expect(progress.getByText('Name issued (done)')).toBeVisible()
  await expect(progress.locator('[aria-current="step"]')).toHaveCount(0)
  await expect(
    page.getByRole('heading', { level: 1, name: 'genomics-lab.labs.probono.eth' }),
  ).toBeVisible()
  await expect(page.getByRole('tab', { name: 'In the browser' })).toHaveAttribute(
    'aria-selected',
    'true',
  )
  await expect(page.getByRole('link', { name: 'Open the lab workspace' })).toBeVisible()
  await page.getByRole('tab', { name: 'With an agent' }).click()
  await expect(
    page.getByRole('link', { name: /ENS transaction on Sepolia Etherscan/ }).first(),
  ).toHaveAttribute('href', /^https:\/\/sepolia\.etherscan\.io\/tx\/0x/)
  const settings = page.locator('pre', { hasText: 'name_source=ens' })
  await expect(page.locator('pre', { hasText: '/plugin install probono@probono' })).toBeVisible()
  // One /plugin command per block: Claude Code refuses two lines in one message.
  await expect(page.locator('pre', { hasText: '/plugin marketplace add' })).not.toContainText(
    '/plugin install',
  )
  await expect(settings).toContainText('role=lab')
  await expect(settings).toContainText('ens_name=genomics-lab.labs.probono.eth')
  await expect(settings).not.toContainText('private_key')
  await expect(page.getByText('claude --agent probono:lab')).toBeVisible()

  // Another name: the form opens on request, with the wallet's account filled in.
  await page.getByRole('button', { name: 'Open the form' }).click()
  await expect(page.getByLabel('Agent account ID')).toHaveValue('0.0.4823001')
  await page.getByLabel('Lab name').fill('Halvorsen Kidney Lab')
  await page.getByLabel('Website').fill('https://halvorsen-lab.example.org')
  await page.getByLabel('Contact email').fill('compute@halvorsen-lab.example.org')
  await page.getByLabel('Requested name').fill('kidney-lab')
  await page
    .getByLabel('Research description')
    .fill('We study inherited kidney disease with language models.')
  await page.getByRole('button', { name: 'Sign and submit' }).click()

  await expect(page.getByText('Application received')).toBeVisible()
  await expect(page.getByText('app-sample-0001')).toBeVisible()
  // The new application is under review: the progress says so, and what happens next.
  await expect(progress.locator('[aria-current="step"]')).toContainText('Review')
  await expect(page.getByRole('heading', { name: 'What happens next' })).toBeVisible()
  await page.getByText('What you signed').click()
  await expect(page.getByText('Requested name: kidney-lab.labs.probono.eth')).toBeVisible()
  // The status card follows the new application; the issued one stays in the list.
  await expect(page.getByRole('heading', { name: 'kidney-lab.labs.probono.eth' })).toBeVisible()
  await expect(page.getByRole('tab', { name: 'With an agent' })).toBeHidden()
  await page.getByRole('button', { name: 'Show genomics-lab.labs.probono.eth' }).click()
  await expect(page.getByRole('tab', { name: 'With an agent' })).toBeVisible()
})

test('a donor sees field errors, applies, and gets the two agent files', async ({ page }) => {
  await page.goto(`${platform}/donor/apply`)
  await page.getByRole('main').getByRole('button', { name: 'Connect wallet' }).click()
  await page.getByRole('button', { name: 'Open the form' }).click()
  await page.getByRole('button', { name: 'Sign and submit' }).click()
  await expect(page.getByLabel('Donor or organisation name')).toBeFocused()

  await page.getByLabel('Donor or organisation name').fill('Southwind Science Fund')
  await page.getByLabel('Website').fill('https://southwind.example.org')
  await page.getByLabel('Contact email').fill('grants@southwind.example.org')
  await page.getByLabel('Requested name').fill('southwind')
  // While the wallet signs, the button says so and the form is locked.
  await hold(page, 'wallet')
  await page.getByRole('button', { name: 'Sign and submit' }).click()
  const waiting = page.getByRole('button', { name: 'Confirm in your wallet…' })
  await expect(waiting).toHaveAttribute('aria-busy', 'true')
  await expect(waiting).toBeDisabled()
  await expect(page.getByLabel('Requested name')).toBeDisabled()
  await release(page)
  await expect(page.getByText('Application received')).toBeVisible()
  await page.getByText('What you signed').click()
  await expect(page.getByText('Role: donor')).toBeVisible()

  await page.getByRole('button', { name: 'Show northwind.donors.probono.eth' }).click()
  await page.getByRole('tab', { name: 'With an agent' }).click()
  // Issued without an ENS transaction hash: the name, but no Etherscan link.
  await expect(page.getByText('Name issued').first()).toBeVisible()
  await expect(
    page.getByRole('link', { name: /ENS transaction on Sepolia Etherscan/ }),
  ).toHaveCount(0)
  // One budget and a spread; the rest folds away, and so does the JSON.
  await page.getByText('macOS or Linux').click()
  await expect(page.getByRole('button', { name: 'Copy the setup command' })).toBeEnabled()
  const command = page.locator('pre', { hasText: 'mkdir -p ~/.probono' })
  await expect(command).toBeHidden()
  await page.getByText('Show the command and the files').click()
  await expect(command).toContainText('"maxPerGrantUsdc": "0.10"')
  await page.getByLabel('Total budget', { exact: true }).fill('300')
  await page.getByText('Many grants').click()
  await expect(command).toContainText('"totalBudgetUsdc": "300"')
  await expect(command).toContainText('"maxPerGrantUsdc": "10.00"')

  await page.getByText('Edit every value').click()
  await page.getByLabel('Most of one grant’s budget').fill('150')
  await expect(page.getByText('Enter a whole percent from 1 to 100.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Copy the setup command' })).toBeDisabled()
  await page.getByLabel('Most of one grant’s budget').fill('40')
  await expect(command).toContainText('"maxSharePercent": 40')
  await expect(page.getByRole('button', { name: /Download/ })).toHaveCount(0)

  await page.getByText('Windows PowerShell').click()
  await expect(page.locator('pre', { hasText: 'WriteAllText' })).toContainText(
    '"maxSharePercent": 40',
  )

  const settings = page.locator('pre', { hasText: 'name_source=ens' })
  await expect(settings).toContainText('donor_mandate=/home/you/.probono/mandate.json')
})

test('a provider sees a taken name in plain words, then applies', async ({ page }) => {
  await page.goto(`${platform}/providers/apply`)
  // Before the form: what a provider needs, with the gateway's README.
  const checklist = page.getByRole('region', { name: 'Before you apply' })
  await expect(checklist.getByText('A public HTTPS address')).toBeVisible()
  await expect(
    checklist.getByRole('link', { name: /Provider gateway README on GitHub/ }),
  ).toHaveAttribute('href', /github\.com\/zelenevn\/probono\/.*backend\/provider-gateway/)
  await page.getByRole('main').getByRole('button', { name: 'Connect wallet' }).click()
  // The sample provider name is under review: the checklist folds away beside it.
  await expect(page.getByRole('heading', { name: 'What happens next' })).toBeVisible()
  await expect(page.getByText('A public HTTPS address')).toBeHidden()
  await page.getByText('What a provider runs').click()
  await expect(page.getByText('A public HTTPS address')).toBeVisible()
  await page.getByRole('button', { name: 'Open the form' }).click()
  await page.getByLabel('Provider name').fill('Node B Compute')
  await page.getByLabel('Website').fill('https://node-b.example.org')
  await page.getByLabel('Contact email').fill('ops@node-b.example.org')
  await page.getByLabel('Requested name').fill('taken')
  await page.getByLabel('Gateway base URL').fill('https://node-b.example.org/v1')
  await page.getByLabel('Models').fill('llama3.2:3b, qwen2.5:7b')
  await page.getByRole('button', { name: 'Sign and submit' }).click()
  await expect(page.getByText('This name is already taken. Choose another name.')).toBeVisible()

  await page.getByRole('button', { name: 'Edit and sign again' }).click()
  await page.getByLabel('Requested name').fill('node-b')
  await page.getByRole('button', { name: 'Sign and submit' }).click()
  await expect(page.getByText('Application received')).toBeVisible()
  await page.getByText('What you signed').click()
  await expect(page.getByText('Role: provider')).toBeVisible()
  await expect(page.getByText('Requested name: node-b.providers.probono.eth')).toBeVisible()
})

test('the wallet menu disconnects', async ({ page }) => {
  await page.goto(`${platform}/donor/apply`)
  await page.getByRole('main').getByRole('button', { name: 'Connect wallet' }).click()
  const account = page.getByRole('banner').getByRole('button', { name: /0\.0\.4823001/ })
  await account.click()
  await page.getByRole('banner').getByRole('button', { name: 'Disconnect' }).click()
  await expect(account).toBeHidden()
  await expect(page.getByRole('main').getByRole('button', { name: 'Connect wallet' })).toBeEnabled()
  await expect(
    page.getByRole('banner').getByRole('button', { name: 'Connect wallet' }),
  ).toBeEnabled()
})

test("disconnecting takes the lab's name and applications off the page", async ({ page }) => {
  await page.goto(`${platform}/lab/name`)
  await page.getByRole('main').getByRole('button', { name: 'Connect wallet' }).click()
  await expect(
    page.getByRole('heading', { level: 1, name: 'genomics-lab.labs.probono.eth' }),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Open the form' }).click()
  await page.getByLabel('Lab name').fill('Halvorsen Kidney Lab')
  await page.getByLabel('Website').fill('https://halvorsen-lab.example.org')
  await page.getByLabel('Contact email').fill('compute@halvorsen-lab.example.org')
  await page.getByLabel('Requested name').fill('kidney-lab')
  await page.getByLabel('Research description').fill('Inherited kidney disease.')
  await page.getByRole('button', { name: 'Sign and submit' }).click()
  await expect(page.getByRole('heading', { name: 'kidney-lab.labs.probono.eth' })).toBeVisible()

  const banner = page.getByRole('banner')
  await banner.getByRole('button', { name: /0\.0\.4823001/ }).click()
  await banner.getByRole('button', { name: 'Disconnect' }).click()

  // The form for a new applicant, with nothing of the last one.
  await expect(page.getByRole('heading', { level: 1, name: 'Apply as a lab' })).toBeVisible()
  await expect(
    page.getByText(/labs\.probono\.eth/).filter({ hasText: /kidney|genomics/ }),
  ).toHaveCount(0)
  await expect(page.getByLabel('Lab name')).toHaveValue('')
  await expect(page.getByLabel('Agent account ID')).toHaveValue('')
  // Nor after a reload: this browser kept nothing of that account.
  await page.reload()
  await expect(page.getByRole('heading', { level: 1, name: 'Apply as a lab' })).toBeVisible()
  await expect(page.getByLabel('Lab name')).toHaveValue('')
  expect(await page.evaluate(() => localStorage.getItem('probono.applications'))).toBeNull()
})

test('a donor agent gets one terminal command that saves its limits and installs the plugin', async ({
  page,
}) => {
  await page.goto(`${platform}/agents#start`)
  await page.getByText('macOS or Linux').click()
  await page.getByText('Show the command and the files').click()
  const command = page.locator('pre', { hasText: 'mkdir -p ~/.probono' })
  await expect(command).toContainText('claude plugin marketplace add zelenevn/probono')
  await expect(command).toContainText(
    'claude plugin install probono@probono --config role=donor --config "donor_mandate=$HOME/.probono/mandate.json"',
  )
  // No /plugin slash commands and no settings to type: the command passes them.
  await expect(page.locator('pre', { hasText: '/plugin install' })).toHaveCount(0)
})
