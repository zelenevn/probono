import { randomBytes } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AccountCreateTransaction, Client, Hbar, PrivateKey, Transaction } from '@hiero-ledger/sdk'
import { canonicalBytes, config, type GrantRequest, readTopic } from '@probono/shared'
import { postMessage } from '@probono/shared/hedera'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type AppSettings, restoredReservations, signerDeps } from '../../src/app.ts'
import { topicPublisher } from '../../src/decision-log.ts'
import { hederaAccountCreator, testnetClient } from '../../src/hedera.ts'
import { transferPreparer } from '../../src/payment-transfer.ts'
import { openRegistryFromLedger } from '../../src/rebuild-command.ts'
import type { GrantRegistry } from '../../src/registry.ts'
import type { ReservationStore } from '../../src/reservations.ts'
import { createSignerServer, SIGNATURE_HEADER } from '../../src/server.ts'
import { loadOperator, type Operator } from '../../src/settings.ts'
import { createScratchTopic, sendUsdc, waitFor } from '../support/testnet.ts'

const SPENDS = [
  'Spends on Hedera testnet, paid by HEDERA_OPERATOR_ID:',
  'one lab account with 3 HBAR; one payee account with no HBAR;',
  'two scratch topics (request feed and receipt log);',
  'one grant account (about 1.5 HBAR in fees); one grant.request from the lab account;',
  'eleven policy.decision messages on the scratch receipt log;',
  '0.020002 USDC from the operator into the grant account, of which 0.01 USDC is paid to the',
  'payee through the Blocky402 facilitator (the facilitator pays that fee); the rest stays.',
  'Uses a throwaway policy key, refund key, bearer token, lab grant key and provider directory;',
  'never POLICY_KEY, REFUND_KEY or the configured topics.',
].join(' ')

const NODE_1 = 'node-1.probono.eth'
const DELISTED = 'node-2.probono.eth'
const UNLISTED = 'node-9.probono.eth'
const MODEL = 'test-model'
const UNIT_PRICE = 10_000n
const BUDGET = 2n * UNIT_PRICE + 2n
const STAND_IN_BLOCK = 7_123_456
const EXPECTED_DECISIONS = 11

const runDir = mkdtempSync(join(tmpdir(), 'signer-payments-'))
const evidencePath = join(runDir, 'evidence.json')
const evidence: Record<string, unknown> = {}
const policyKey = PrivateKey.generateED25519()
const refundKey = PrivateKey.generateED25519()
const labGrantKey = PrivateKey.generateED25519()
const grantsToken = randomBytes(32).toString('hex')

let operator: Operator
let settings: AppSettings
let registry: GrantRegistry
let reservations: ReservationStore
let client: Client
let labClient: Client
let labAccountId: string
let payeeAccountId: string
let server: Server
let baseUrl: string
let grant: { grantId: string; accountId: string }
let settledTransactionId: string
let heldTransactionId: string

function record(name: string, value: unknown): void {
  evidence[name] = value
  writeFileSync(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`)
}

async function createAccount(key: PrivateKey, hbar: number, memo: string): Promise<string> {
  const response = await new AccountCreateTransaction()
    .setKeyWithoutAlias(key.publicKey)
    .setInitialBalance(new Hbar(hbar))
    .setMaxAutomaticTokenAssociations(-1)
    .setAccountMemo(memo)
    .execute(client)
  const accountId = (await response.getReceipt(client)).accountId?.toString()
  if (!accountId) throw new Error('the account creation receipt names no account')
  return accountId
}

function writeProviderDirectory(): string {
  const path = join(runDir, 'providers.json')
  const directory = {
    block: STAND_IN_BLOCK,
    providers: {
      [NODE_1]: { account: payeeAccountId, status: 'active' },
      [DELISTED]: { account: payeeAccountId, status: 'delisted' },
    },
  }
  writeFileSync(path, `${JSON.stringify(directory, null, 2)}\n`)
  return path
}

function grantRequest(fundBy: number): GrantRequest {
  return {
    v: 1,
    type: 'grant.request',
    grantId: grant.grantId,
    lab: 'lab-signer-test.probono.eth',
    title: 'Policy signer payment test',
    specUri: 'https://example.org/specs/signer-payment-test.md',
    specHash: 'd'.repeat(64),
    plan: [
      { provider: NODE_1, model: MODEL, calls: 2, unitPrice: UNIT_PRICE.toString() },
      { provider: DELISTED, model: MODEL, calls: 1, unitPrice: '1' },
      { provider: UNLISTED, model: MODEL, calls: 1, unitPrice: '1' },
    ],
    budget: BUDGET.toString(),
    fundBy,
    spendBy: fundBy + 3_600,
    account: grant.accountId,
  }
}

function paymentBody(overrides: Record<string, unknown> = {}) {
  return {
    requestId: `req-${randomBytes(6).toString('hex')}`,
    grantId: grant.grantId,
    provider: NODE_1,
    model: MODEL,
    amount: UNIT_PRICE.toString(),
    asset: config.usdc.tokenId,
    payTo: payeeAccountId,
    feePayer: config.facilitator.feePayer,
    requestedAt: Math.floor(Date.now() / 1000),
    ...overrides,
  }
}

function signatureOf(body: unknown, key = labGrantKey): string {
  return Buffer.from(key.sign(canonicalBytes(body))).toString('hex')
}

async function post(body: unknown, signature?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (signature !== undefined) headers[SIGNATURE_HEADER] = signature
  const started = performance.now()
  const response = await fetch(`${baseUrl}/payments`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  })
  const answer = await response.json()
  return { status: response.status, body: answer, ms: Math.round(performance.now() - started) }
}

async function pay(overrides: Record<string, unknown> = {}) {
  const body = paymentBody(overrides)
  return post(body, signatureOf(body))
}

async function grantView() {
  return (await fetch(`${baseUrl}/grants/${grant.grantId}`)).json()
}

async function facilitator(path: '/verify' | '/settle', transaction: string, amount: bigint) {
  const requirements = {
    scheme: 'exact',
    network: 'hedera:testnet',
    asset: config.usdc.tokenId,
    amount: amount.toString(),
    payTo: payeeAccountId,
    maxTimeoutSeconds: 60,
    extra: { feePayer: config.facilitator.feePayer },
  }
  const paymentPayload = {
    x402Version: 2,
    resource: {
      url: 'probono://signer-network-test',
      description: 'policy signer network test',
      mimeType: 'application/json',
    },
    accepted: requirements,
    payload: { transaction },
  }
  const response = await fetch(`${config.facilitator.url}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ x402Version: 2, paymentPayload, paymentRequirements: requirements }),
    signal: AbortSignal.timeout(60_000),
  })
  return { status: response.status, body: await response.json() }
}

async function countersign(base64: string): Promise<string> {
  const transaction = Transaction.fromBytes(Buffer.from(base64, 'base64'))
  const signed = await transaction.sign(labGrantKey)
  return Buffer.from(signed.toBytes()).toString('base64')
}

beforeAll(async () => {
  console.log(SPENDS)
  operator = await loadOperator(process.env)
  client = testnetClient(operator)
  const requestTopicId = await createScratchTopic(client, 'requests')
  const receiptTopicId = await createScratchTopic(client, 'receipts')
  const labKey = PrivateKey.generateED25519()
  labAccountId = await createAccount(labKey, 3, 'probono:signer-test:lab')
  labClient = Client.forTestnet().setOperator(labAccountId, labKey)
  payeeAccountId = await createAccount(PrivateKey.generateED25519(), 0, 'probono:signer-test:payee')
  settings = {
    policyKey,
    refundKey,
    grantsToken,
    maxOpenGrants: 50,
    operatorAccountId: operator.operatorAccountId,
    facilitatorFeePayer: config.facilitator.feePayer,
    usdcTokenId: config.usdc.tokenId,
    requestTopicId,
    receiptTopicId,
    providerDirectoryPath: writeProviderDirectory(),
    perCallCap: null,
    mirrorNodeUrl: config.mirrorNodeUrl,
  }
  const opened = await openRegistryFromLedger({
    operatorAccountId: operator.operatorAccountId,
    policyPublicKeyHex: policyKey.publicKey.toStringRaw(),
    registryPath: join(runDir, 'grants.json'),
  })
  registry = opened.registry
  reservations = await restoredReservations({ settings, registry })
  expect(reservations.all()).toEqual([])
  server = createSignerServer(
    signerDeps({
      settings,
      registry,
      reservations,
      createAccount: hederaAccountCreator(client),
      prepareTransfer: transferPreparer(client, policyKey),
      publish: topicPublisher(client, receiptTopicId),
    }),
  )
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  record('run', {
    labAccountId,
    payeeAccountId,
    requestTopicId,
    receiptTopicId,
    throwawayPolicyKey: policyKey.publicKey.toStringRaw(),
    providerDirectory: settings.providerDirectoryPath,
  })
  console.log(`evidence in ${evidencePath}`)
})

afterAll(async () => {
  await new Promise((resolve) => server?.close(resolve))
  client?.close()
  labClient?.close()
})

describe('payments from a grant on testnet', () => {
  it('opens and funds a grant until it may spend', async () => {
    const response = await fetch(`${baseUrl}/grants`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${grantsToken}` },
      body: JSON.stringify({ labGrantKey: labGrantKey.publicKey.toStringRaw(), labAccountId }),
    })
    expect(response.status).toBe(201)
    grant = await response.json()
    const fundBy = Math.floor(Date.now() / 1000) + 1_800
    const request = await postMessage(labClient, settings.requestTopicId, grantRequest(fundBy))
    await waitFor(grantView, (view) => view.state === 'open', 'the grant to open')
    const funding = await sendUsdc(client, operator.operatorAccountId, grant.accountId, BUDGET)
    const view = await waitFor(grantView, (body) => body.spendingAllowed === true, 'activation')
    record('grant', { ...grant, request: request.txId, funding })
    expect(view).toMatchObject({ state: 'active', spendable: BUDGET.toString(), reserved: '0' })
  })

  it('answers 4xx to malformed, unsigned, wrongly signed and stale requests', async () => {
    const body = paymentBody()
    const malformed = { ...body, amount: 10_000 }
    const stale = paymentBody({ requestedAt: Math.floor(Date.now() / 1000) - 120 })
    const answers = {
      malformed: await post(malformed, signatureOf(malformed)),
      unsigned: await post(body),
      wronglySigned: await post(body, signatureOf(body, PrivateKey.generateED25519())),
      stale: await post(stale, signatureOf(stale)),
    }
    record('rejected', answers)
    expect(answers.malformed).toMatchObject({ status: 400, body: { error: 'invalid_request' } })
    expect(answers.unsigned).toMatchObject({ status: 401, body: { error: 'unauthorized' } })
    expect(answers.wronglySigned).toMatchObject({ status: 401, body: { error: 'unauthorized' } })
    expect(answers.stale).toMatchObject({ status: 400, body: { error: 'stale_request' } })
    expect(await grantView()).toMatchObject({ reserved: '0', reservations: [] })
  })

  it('refuses requests that fail a check, each with its reason', async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ asset: '0.0.429275' }, 'wrong_asset'],
      [{ feePayer: '0.0.9185802' }, 'wrong_fee_payer'],
      [{ model: 'another-model' }, 'not_in_plan'],
      [{ provider: UNLISTED, amount: '1' }, 'provider_not_found'],
      [{ payTo: labAccountId }, 'payee_mismatch'],
      [{ provider: DELISTED, amount: '1' }, 'provider_delisted'],
      [{ amount: '0' }, 'amount_not_positive'],
      [{ amount: (UNIT_PRICE + 1n).toString() }, 'amount_above_unit_price'],
    ]
    const answers = []
    for (const [overrides, reason] of cases) {
      const answer = await pay(overrides)
      answers.push({ overrides, answer })
      expect(answer).toMatchObject({ status: 200, body: { approved: false, reason } })
    }
    record('refused', answers)
    expect(await grantView()).toMatchObject({ reserved: '0' })
  })

  it('approves a payment that settles through the facilitator and then counts as spent', async () => {
    const answer = await pay()
    expect(answer).toMatchObject({ status: 200, body: { approved: true } })
    settledTransactionId = answer.body.transactionId
    expect(await grantView()).toMatchObject({
      reserved: UNIT_PRICE.toString(),
      reservations: [{ transactionId: settledTransactionId }],
    })
    const transaction = await countersign(answer.body.transaction)
    const verify = await facilitator('/verify', transaction, UNIT_PRICE)
    expect(verify.body).toMatchObject({ isValid: true })
    const settle = await facilitator('/settle', transaction, UNIT_PRICE)
    expect(settle.body).toMatchObject({ success: true })
    const view = await waitFor(
      grantView,
      (body) =>
        body.payments?.some(
          (p: { transactionId: string }) => p.transactionId === settledTransactionId,
        ),
      'the payment on the ledger',
    )
    record('settled', {
      answer: answer.body,
      postPaymentsMs: answer.ms,
      verify: verify.body,
      settle: settle.body,
      view,
    })
    expect(view).toMatchObject({
      spent: UNIT_PRICE.toString(),
      reserved: '0',
      reservations: [],
      spendable: (BUDGET - UNIT_PRICE).toString(),
      payments: [{ transactionId: settledTransactionId, amount: UNIT_PRICE.toString() }],
    })
  })

  it('rebuilds after a restart the open reservations it held before', async () => {
    const held = await pay()
    expect(held).toMatchObject({ body: { approved: true } })
    heldTransactionId = held.body.transactionId
    const before = reservations.forGrant(grant.grantId)
    expect(before.map((reservation) => reservation.transactionId)).toEqual([heldTransactionId])
    const restored = await restoredReservations({ settings, registry })
    const view = await grantView()
    const stillOpen = restored
      .forGrant(grant.grantId)
      .filter((reservation) => reservation.transactionId !== settledTransactionId)
    record('restart', {
      postPaymentsMs: held.ms,
      before: before.map((r) => ({ ...r, amount: r.amount.toString() })),
      restored: restored.all().map((r) => ({ ...r, amount: r.amount.toString() })),
      view,
    })
    expect(stillOpen).toEqual(before)
    expect(view).toMatchObject({ reserved: UNIT_PRICE.toString(), spendable: '2' })
  })

  it('refuses a payment that, with what is spent and reserved, exceeds the budget', async () => {
    await expect(pay()).resolves.toMatchObject({
      status: 200,
      body: { approved: false, reason: 'over_budget' },
    })
  })

  it('puts every decision on the scratch receipt log as a valid policy.decision', async () => {
    const log = await waitFor(
      () => readTopic({ topicId: settings.receiptTopicId }),
      (read) => read.messages.length >= EXPECTED_DECISIONS,
      'the decisions on the receipt log',
    )
    record('receiptLog', { messages: log.messages, rejected: log.rejected })
    expect(log.rejected).toEqual([])
    expect(log.messages).toHaveLength(EXPECTED_DECISIONS)
    for (const entry of log.messages) {
      expect(entry.payer).toBe(operator.operatorAccountId)
      expect(entry.message).toMatchObject({ type: 'policy.decision', grantId: grant.grantId })
    }
    const approvedTx = log.messages.flatMap((entry) =>
      entry.message.type === 'policy.decision' && entry.message.approved
        ? [entry.message.txId]
        : [],
    )
    expect(approvedTx).toEqual([settledTransactionId, heldTransactionId])
  })
})
