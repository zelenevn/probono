import { readFileSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  AccountCreateTransaction,
  AccountId,
  Client,
  Hbar,
  PrivateKey,
  TokenId,
  TransferTransaction,
} from '@hiero-ledger/sdk'
import { config, type GrantRequest } from '@probono/shared'
import { postMessage } from '@probono/shared/hedera'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { signerDeps } from '../../src/app.ts'
import { checkGrantKey } from '../../src/grant-key-check.ts'
import { hederaAccountCreator, testnetClient } from '../../src/hedera.ts'
import { fetchAccount } from '../../src/mirror.ts'
import { runRebuild } from '../../src/rebuild-command.ts'
import { GrantRegistry } from '../../src/registry.ts'
import { createSignerServer } from '../../src/server.ts'
import { loadSettings, type Settings } from '../../src/settings.ts'

const SPENDS = [
  'Spends on Hedera testnet, paid by HEDERA_OPERATOR_ID:',
  'one lab account with 3 HBAR; three grant accounts (about 1.5 HBAR in fees each);',
  'three grant.request messages from the lab account;',
  '0.025 USDC from the operator into one grant account, where it stays.',
].join(' ')

const BUDGET = 20_000n
const fixtures = JSON.parse(
  readFileSync(new URL('../fixtures/mirror-keys.json', import.meta.url), 'utf8'),
)

let settings: Settings
let client: Client
let labClient: Client
let labAccountId: string
let server: Server
let baseUrl: string

async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, label: string) {
  const deadline = Date.now() + 90_000
  let last: T | undefined
  while (Date.now() < deadline) {
    try {
      last = await read()
      if (done(last)) return last
    } catch {
      last = undefined
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000))
  }
  throw new Error(`timed out waiting for ${label}; last value ${JSON.stringify(last)}`)
}

async function call(method: string, path: string, body?: unknown) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: response.status, body: await response.json() }
}

async function openGrant() {
  const labGrantKey = PrivateKey.generateED25519().publicKey
  const response = await call('POST', '/grants', {
    labGrantKey: labGrantKey.toStringRaw(),
    labAccountId,
  })
  expect(response.status).toBe(201)
  return { ...(response.body as { grantId: string; accountId: string }), labGrantKey }
}

function grantRequest(grantId: string, account: string, fundBy: number): GrantRequest {
  return {
    v: 1,
    type: 'grant.request',
    grantId,
    lab: 'lab-signer-test.probono.eth',
    title: 'Policy signer network test',
    specUri: 'https://example.org/specs/signer-network-test.md',
    specHash: 'c'.repeat(64),
    plan: [{ provider: 'node-1.probono.eth', model: 'test-model', calls: 2, unitPrice: '10000' }],
    budget: BUDGET.toString(),
    fundBy,
    spendBy: fundBy + 3_600,
    account,
  }
}

async function fund(accountId: string, amount: bigint) {
  const token = TokenId.fromString(config.usdc.tokenId)
  const response = await new TransferTransaction()
    .addTokenTransfer(token, AccountId.fromString(settings.operatorAccountId), -amount)
    .addTokenTransfer(token, AccountId.fromString(accountId), amount)
    .execute(client)
  const receipt = await response.getReceipt(client)
  expect(receipt.status.toString()).toBe('SUCCESS')
  return response.transactionId.toString()
}

const grantState = (grantId: string) => async () => (await call('GET', `/grants/${grantId}`)).body

beforeAll(async () => {
  console.log(SPENDS)
  settings = await loadSettings(process.env)
  client = testnetClient(settings)
  const labKey = PrivateKey.generateED25519()
  const created = await new AccountCreateTransaction()
    .setKeyWithoutAlias(labKey.publicKey)
    .setInitialBalance(new Hbar(3))
    .setAccountMemo('probono:signer-test:lab')
    .execute(client)
  labAccountId = (await created.getReceipt(client)).accountId?.toString() ?? ''
  labClient = Client.forTestnet().setOperator(labAccountId, labKey)
  const registry = GrantRegistry.open(settings.registryPath)
  server = createSignerServer(
    signerDeps({
      settings: { ...settings, maxOpenGrants: 1_000 },
      registry,
      createAccount: hederaAccountCreator(client),
    }),
  )
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  console.log(`lab account ${labAccountId}, registry ${settings.registryPath}`)
})

afterAll(async () => {
  await new Promise((resolve) => server?.close(resolve))
  client?.close()
  labClient?.close()
})

describe('policy signer on testnet', () => {
  it('opens a grant account whose Mirror Node key passes the structure check', async () => {
    const opened = await openGrant()
    console.log(`stage 1 grant ${opened.grantId} account ${opened.accountId}`)
    const account = await waitFor(
      () => fetchAccount(opened.accountId),
      () => true,
      `account ${opened.accountId} on the Mirror Node`,
    )
    expect(account.memo).toBe(`probono:grant:${opened.grantId}`)
    const policyHex = settings.policyKey.publicKey.toStringRaw()
    expect(checkGrantKey(account.key, policyHex)).toEqual({
      ok: true,
      keys: {
        policy: { type: 'ED25519', hex: policyHex },
        lab: { type: 'ED25519', hex: opened.labGrantKey.toStringRaw() },
        refund: { type: 'ED25519', hex: settings.refundKey.publicKey.toStringRaw() },
      },
    })
    expect(
      checkGrantKey(account.key, PrivateKey.generateED25519().publicKey.toStringRaw()),
    ).toMatchObject({
      ok: false,
      reason: 'policy_key_mismatch',
    })
    expect(checkGrantKey(fixtures.flat.key, policyHex)).toMatchObject({
      ok: false,
      reason: 'wrong_structure',
    })
    const raw = await (
      await fetch(`${config.mirrorNodeUrl}/api/v1/accounts/${opened.accountId}`)
    ).json()
    expect(raw.max_automatic_token_associations).toBe(1)
    expect(raw.balance.balance).toBe(0)
  })

  it('shows a grant with no valid request as awaiting_request', async () => {
    const opened = await openGrant()
    console.log(`awaiting grant ${opened.grantId} account ${opened.accountId}`)
    const view = await waitFor(grantState(opened.grantId), (body) => 'state' in body, 'a view')
    expect(view).toMatchObject({ state: 'awaiting_request', spendingAllowed: false, terms: null })
  })

  it('shows a grant funded with 0.01 and 0.015 USDC against 0.02 as active', async () => {
    const opened = await openGrant()
    const fundBy = Math.floor(Date.now() / 1000) + 1_800
    const posted = await postMessage(
      labClient,
      settings.requestTopicId,
      grantRequest(opened.grantId, opened.accountId, fundBy),
    )
    console.log(`active grant ${opened.grantId} account ${opened.accountId} request ${posted.txId}`)
    await waitFor(grantState(opened.grantId), (body) => body.state === 'open', 'state open')
    const first = await fund(opened.accountId, 10_000n)
    const second = await fund(opened.accountId, 15_000n)
    console.log(`funding ${first} and ${second}`)
    const view = await waitFor(
      grantState(opened.grantId),
      (body) => body.contributions?.length === 2 && body.checkHolds === true,
      'two contributions',
    )
    console.log(JSON.stringify(view, null, 2))
    expect(view).toMatchObject({
      state: 'active',
      spendingAllowed: true,
      accepted: '20000',
      excess: '5000',
      balance: '25000',
      reserved: '0',
      checkHolds: true,
      conserving: true,
      contributions: [
        { contributor: settings.operatorAccountId, accepted: '10000', excess: '0' },
        { contributor: settings.operatorAccountId, accepted: '10000', excess: '5000' },
      ],
    })
  })

  it('shows a grant whose fundBy passed unfunded as refunded', async () => {
    const opened = await openGrant()
    const fundBy = Math.floor(Date.now() / 1000) + 20
    const posted = await postMessage(
      labClient,
      settings.requestTopicId,
      grantRequest(opened.grantId, opened.accountId, fundBy),
    )
    console.log(
      `refunded grant ${opened.grantId} account ${opened.accountId} request ${posted.txId}`,
    )
    const view = await waitFor(
      grantState(opened.grantId),
      (body) => body.state === 'refunded',
      'refunded',
    )
    expect(view).toMatchObject({ state: 'refunded', spendingAllowed: false, accepted: '0' })
  })

  it('rebuilds from the ledger a registry equal to the registry file', async () => {
    const report = await waitFor(
      () =>
        runRebuild({
          operatorAccountId: settings.operatorAccountId,
          policyPublicKeyHex: settings.policyKey.publicKey.toStringRaw(),
          registryPath: settings.registryPath,
          write: false,
        }),
      (result) => result.equal,
      'the rebuilt registry to match the file',
    )
    console.log(
      `rebuilt ${report.rebuilt.length} grants; skipped ${JSON.stringify(report.skipped)}`,
    )
    expect(report.equal).toBe(true)
    expect(report.rebuilt.length).toBeGreaterThanOrEqual(4)
  })
})
