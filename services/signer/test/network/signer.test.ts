import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AccountCreateTransaction,
  AccountId,
  Client,
  Hbar,
  PrivateKey,
  TokenId,
  TopicCreateTransaction,
  TransferTransaction,
} from '@hiero-ledger/sdk'
import { config, type GrantRequest } from '@probono/shared'
import { postMessage } from '@probono/shared/hedera'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type AppSettings, signerDeps } from '../../src/app.ts'
import { checkGrantKey } from '../../src/grant-key-check.ts'
import { hederaAccountCreator, testnetClient } from '../../src/hedera.ts'
import { fetchAccount } from '../../src/mirror.ts'
import { openRegistryFromLedger, runRebuild } from '../../src/rebuild-command.ts'
import type { GrantRegistry } from '../../src/registry.ts'
import { createSignerServer } from '../../src/server.ts'
import { loadOperator, type Operator } from '../../src/settings.ts'

const SPENDS = [
  'Spends on Hedera testnet, paid by HEDERA_OPERATOR_ID:',
  'one lab account with 3 HBAR; one scratch topic;',
  'four grant accounts (about 1.5 HBAR in fees each);',
  'two grant.request messages on the scratch topic from the lab account;',
  '0.025 USDC from the operator into one grant account, where it stays.',
  'Uses a throwaway policy key, refund key and bearer token; never POLICY_KEY or the configured topics.',
].join(' ')

const BUDGET = 20_000n
const fixtures = JSON.parse(
  readFileSync(new URL('../fixtures/mirror-keys.json', import.meta.url), 'utf8'),
)

const runDir = mkdtempSync(join(tmpdir(), 'signer-network-'))
const evidencePath = join(runDir, 'evidence.json')
const evidence: Record<string, unknown> = {}
const policyKey = PrivateKey.generateED25519()
const refundKey = PrivateKey.generateED25519()
const grantsToken = randomBytes(32).toString('hex')

let operator: Operator
let settings: AppSettings & { registryPath: string }
let registry: GrantRegistry
let client: Client
let labClient: Client
let labAccountId: string
let server: Server
let baseUrl: string

function record(name: string, value: unknown): void {
  evidence[name] = value
  writeFileSync(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`)
}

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
    headers:
      body === undefined
        ? {}
        : { 'content-type': 'application/json', authorization: `Bearer ${grantsToken}` },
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
  return {
    ...(response.body as { grantId: string; accountId: string; transactionId: string }),
    labGrantKey,
  }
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
    .addTokenTransfer(token, AccountId.fromString(operator.operatorAccountId), -amount)
    .addTokenTransfer(token, AccountId.fromString(accountId), amount)
    .execute(client)
  const receipt = await response.getReceipt(client)
  expect(receipt.status.toString()).toBe('SUCCESS')
  return response.transactionId.toString()
}

async function createScratchTopic(): Promise<string> {
  const response = await new TopicCreateTransaction()
    .setTopicMemo(`probono:signer-test:${Date.now()}`)
    .execute(client)
  const topicId = (await response.getReceipt(client)).topicId?.toString()
  if (!topicId) throw new Error('the topic creation receipt names no topic')
  return topicId
}

const grantState = (grantId: string) => async () => (await call('GET', `/grants/${grantId}`)).body

const policyHex = () => policyKey.publicKey.toStringRaw()

beforeAll(async () => {
  console.log(SPENDS)
  operator = await loadOperator(process.env)
  client = testnetClient(operator)
  const requestTopicId = await createScratchTopic()
  expect([config.topics.requests.id, config.topics.receipts.id]).not.toContain(requestTopicId)
  settings = {
    policyKey,
    refundKey,
    grantsToken,
    maxOpenGrants: 50,
    operatorAccountId: operator.operatorAccountId,
    facilitatorFeePayer: config.facilitator.feePayer,
    usdcTokenId: config.usdc.tokenId,
    requestTopicId,
    mirrorNodeUrl: config.mirrorNodeUrl,
    registryPath: join(runDir, 'grants.json'),
  }
  const labKey = PrivateKey.generateED25519()
  const created = await new AccountCreateTransaction()
    .setKeyWithoutAlias(labKey.publicKey)
    .setInitialBalance(new Hbar(3))
    .setAccountMemo('probono:signer-test:lab')
    .execute(client)
  labAccountId = (await created.getReceipt(client)).accountId?.toString() ?? ''
  labClient = Client.forTestnet().setOperator(labAccountId, labKey)
  const opened = await openRegistryFromLedger({
    operatorAccountId: operator.operatorAccountId,
    policyPublicKeyHex: policyHex(),
    registryPath: settings.registryPath,
  })
  registry = opened.registry
  expect(registry.list()).toEqual([])
  server = createSignerServer(
    signerDeps({ settings, registry, createAccount: hederaAccountCreator(client) }),
  )
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  record('run', {
    labAccountId,
    scratchTopic: requestTopicId,
    throwawayPolicyKey: policyHex(),
    registryPath: settings.registryPath,
  })
  console.log(`evidence in ${evidencePath}`)
})

afterAll(async () => {
  await new Promise((resolve) => server?.close(resolve))
  client?.close()
  labClient?.close()
})

describe('policy signer on testnet', () => {
  it('refuses POST /grants without the bearer token', async () => {
    const response = await fetch(`${baseUrl}/grants`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ labGrantKey: policyHex(), labAccountId }),
    })
    expect(response.status).toBe(401)
  })

  it('opens a grant account whose Mirror Node key passes the structure check', async () => {
    const opened = await openGrant()
    record('keyCheckGrant', opened)
    const account = await waitFor(
      () => fetchAccount(opened.accountId),
      () => true,
      `account ${opened.accountId} on the Mirror Node`,
    )
    expect(account.memo).toBe(`probono:grant:${opened.grantId}`)
    expect(checkGrantKey(account.key, policyHex())).toEqual({
      ok: true,
      keys: {
        policy: { type: 'ED25519', hex: policyHex() },
        lab: { type: 'ED25519', hex: opened.labGrantKey.toStringRaw() },
        refund: { type: 'ED25519', hex: refundKey.publicKey.toStringRaw() },
      },
    })
    expect(
      checkGrantKey(account.key, PrivateKey.generateED25519().publicKey.toStringRaw()),
    ).toMatchObject({ ok: false, reason: 'policy_key_mismatch' })
    expect(checkGrantKey(fixtures.flat.key, policyHex())).toMatchObject({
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
    const view = await waitFor(grantState(opened.grantId), (body) => 'state' in body, 'a view')
    record('awaitingGrant', { ...opened, state: view.state })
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
    await waitFor(grantState(opened.grantId), (body) => body.state === 'open', 'state open')
    const funding = [await fund(opened.accountId, 10_000n), await fund(opened.accountId, 15_000n)]
    const view = await waitFor(
      grantState(opened.grantId),
      (body) => body.contributions?.length === 2 && body.checkHolds === true,
      'two contributions',
    )
    record('activeGrant', { ...opened, request: posted.txId, funding, view })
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
        { contributor: operator.operatorAccountId, accepted: '10000', excess: '0' },
        { contributor: operator.operatorAccountId, accepted: '10000', excess: '5000' },
      ],
    })
  })

  it('shows a grant whose fundBy passed unfunded as expired', async () => {
    const opened = await openGrant()
    const fundBy = Math.floor(Date.now() / 1000) + 20
    const posted = await postMessage(
      labClient,
      settings.requestTopicId,
      grantRequest(opened.grantId, opened.accountId, fundBy),
    )
    const view = await waitFor(
      grantState(opened.grantId),
      (body) => body.state === 'expired',
      'expired',
    )
    record('expiredGrant', { ...opened, request: posted.txId, state: view.state })
    expect(view).toMatchObject({ state: 'expired', spendingAllowed: false, accepted: '0' })
  })

  it('rebuilds from the ledger a registry equal to the registry file', async () => {
    const source = {
      operatorAccountId: operator.operatorAccountId,
      policyPublicKeyHex: policyHex(),
      registryPath: settings.registryPath,
    }
    const report = await waitFor(
      () => runRebuild({ ...source, write: false }),
      (result) => result.equal,
      'the rebuilt registry to match the file',
    )
    const atStartup = await openRegistryFromLedger(source)
    record('rebuild', {
      grants: report.rebuilt.length,
      skipped: report.skipped,
      otherPolicy: report.otherPolicy.length,
    })
    expect(report.equal).toBe(true)
    expect(report.rebuilt).toHaveLength(4)
    expect(report.skipped).toEqual([])
    expect(atStartup.registry.list()).toEqual(registry.list())
  })
})
