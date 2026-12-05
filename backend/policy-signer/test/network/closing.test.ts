import { randomBytes } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AccountId,
  Client,
  PrivateKey,
  ReceiptStatusError,
  TokenId,
  TransferTransaction,
} from '@hiero-ledger/sdk'
import { config, type GrantRequest, readTopic, toMirrorTxId } from '@probono/shared'
import { postMessage } from '@probono/shared/hedera'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type AppSettings, restoredReservations, wireSigner } from '../../src/app.ts'
import { MAX_TOKEN_ADJUSTMENTS } from '../../src/closing.ts'
import { repeatEvery } from '../../src/closing-job.ts'
import { topicPublisher } from '../../src/decision-log.ts'
import { hederaAccountCreator, testnetClient } from '../../src/hedera.ts'
import { transferPreparer } from '../../src/payment-transfer.ts'
import { openRegistryFromLedger } from '../../src/rebuild-command.ts'
import { MemoryGrantRegistry } from '../../src/registry.ts'
import { returnSubmitter } from '../../src/return-transfer.ts'
import { createSignerServer, SIGNATURE_HEADER } from '../../src/server.ts'
import { loadOperator, type Operator } from '../../src/settings.ts'
import { countersign, facilitator } from '../support/facilitator.ts'
import { labSignature, NODE_1, writeProviderDirectory } from '../support/payments.ts'
import {
  createAccount,
  createScratchTopic,
  evidenceRecorder,
  sendUsdc,
  waitFor,
} from '../support/testnet.ts'

const SPENDS = [
  'Spends on Hedera testnet, paid by HEDERA_OPERATOR_ID:',
  'one lab account with 3 HBAR; one payee and two donor accounts with no HBAR;',
  'two scratch topics (request feed and receipt log); two grant accounts (about 1.5 HBAR in fees each);',
  'two grant.request and one grant.result from the lab account; two grant.closed and one',
  'policy.decision from the operator; the fees of every USDC transfer below;',
  'two limit probes: 0.000009 USDC to nine accounts (five new throwaway accounts with no HBAR,',
  'plus the lab, payee and donor accounts), and one transfer refused at consensus (fee only);',
  '0.028 USDC from the operator to the two donors, of which 0.01 USDC is paid to the payee through',
  'the Blocky402 facilitator (the facilitator pays that fee); the grants return the rest to the',
  'donors, and the donors send it back to the operator at the end.',
  'Uses a throwaway policy key, refund key, bearer token, lab grant key and provider directory;',
  'never POLICY_KEY, REFUND_KEY or the configured topics.',
].join(' ')

const MODEL = 'test-model'
const UNIT_PRICE = 10_000n
const BUDGET = 2n * UNIT_PRICE
const DONOR_A_GIVES = 7_001n
const DONOR_B_GIVES = 15_999n
const DONOR_B_EXCESS = DONOR_A_GIVES + DONOR_B_GIVES - BUDGET
const UNSPENT = BUDGET - UNIT_PRICE
const REFUND_A = (UNSPENT * DONOR_A_GIVES) / BUDGET + 1n
const REFUND_B = (UNSPENT * (DONOR_B_GIVES - DONOR_B_EXCESS)) / BUDGET
const EXPIRING_A = 3_000n
const EXPIRING_B = 2_000n
const FUND_BY_DELAY_SECONDS = 45
const CLOSING_INTERVAL_MS = 3_000
const LONG_WAIT_MS = 240_000

const runDir = mkdtempSync(join(tmpdir(), 'signer-closing-'))
const evidencePath = join(runDir, 'evidence.json')
const record = evidenceRecorder(evidencePath)
const policyKey = PrivateKey.generateED25519()
const refundKey = PrivateKey.generateED25519()
const labGrantKey = PrivateKey.generateED25519()
const donorAKey = PrivateKey.generateED25519()
const donorBKey = PrivateKey.generateED25519()
const grantsToken = randomBytes(32).toString('hex')

let operator: Operator
let settings: AppSettings
let client: Client
let labClient: Client
let labAccountId: string
let payeeAccountId: string
let donorA: string
let donorB: string
let server: Server
let baseUrl: string
let stopClosing: () => void
let closing: { grantId: string; accountId: string }
let expiring: { grantId: string; accountId: string }
let fundBy: number
let paymentTransactionId: string

async function probeTransfer(recipients: string[]) {
  const token = TokenId.fromString(config.usdc.tokenId)
  const transfer = new TransferTransaction().addTokenTransfer(
    token,
    AccountId.fromString(operator.operatorAccountId),
    -BigInt(recipients.length),
  )
  for (const account of recipients) {
    transfer.addTokenTransfer(token, AccountId.fromString(account), 1n)
  }
  const response = await transfer.execute(client)
  const transactionId = toMirrorTxId(response.transactionId.toString())
  const receipt = await response.getReceipt(client).then(
    (done) => done.status.toString(),
    (error: unknown) =>
      error instanceof ReceiptStatusError ? error.status.toString() : String(error),
  )
  return { adjustments: recipients.length + 1, transactionId, status: receipt }
}

function grantRequest(
  grant: { grantId: string; accountId: string },
  deadline: number,
): GrantRequest {
  return {
    v: 1,
    type: 'grant.request',
    grantId: grant.grantId,
    lab: 'lab-signer-test.probono.eth',
    title: 'Policy signer closing test',
    specUri: 'https://example.org/specs/signer-closing-test.md',
    specHash: 'e'.repeat(64),
    plan: [{ provider: NODE_1, model: MODEL, calls: 2, unitPrice: UNIT_PRICE.toString() }],
    budget: BUDGET.toString(),
    fundBy: deadline,
    spendBy: deadline + 3_600,
    account: grant.accountId,
  }
}

async function openGrant() {
  const response = await fetch(`${baseUrl}/grants`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${grantsToken}` },
    body: JSON.stringify({ labGrantKey: labGrantKey.publicKey.toStringRaw(), labAccountId }),
  })
  expect(response.status).toBe(201)
  return response.json()
}

async function view(grantId: string) {
  return (await fetch(`${baseUrl}/grants/${grantId}`)).json()
}

async function pay() {
  const body = {
    requestId: `req-${randomBytes(6).toString('hex')}`,
    grantId: closing.grantId,
    provider: NODE_1,
    model: MODEL,
    amount: UNIT_PRICE.toString(),
    asset: config.usdc.tokenId,
    payTo: payeeAccountId,
    feePayer: config.facilitator.feePayer,
    requestedAt: Math.floor(Date.now() / 1000),
  }
  const response = await fetch(`${baseUrl}/payments`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [SIGNATURE_HEADER]: labSignature(body, labGrantKey),
    },
    body: JSON.stringify(body),
  })
  return { status: response.status, body: await response.json() }
}

type ViewReturn = {
  kind: string
  transactionId: string
  credits: { account: string; amount: string }[]
}

function returnsOfKind(body: { returns?: ViewReturn[] }, kind: string): ViewReturn[] {
  return (body.returns ?? []).filter((entry) => entry.kind === kind)
}

async function closedMessages(grantId: string) {
  const feed = await readTopic({ topicId: settings.requestTopicId })
  return feed.messages.filter(
    (entry) =>
      entry.payer === operator.operatorAccountId &&
      entry.message.type === 'grant.closed' &&
      entry.message.grantId === grantId,
  )
}

beforeAll(async () => {
  console.log(SPENDS)
  operator = await loadOperator(process.env)
  client = testnetClient(operator)
  const requestTopicId = await createScratchTopic(client, 'closing-requests')
  const receiptTopicId = await createScratchTopic(client, 'closing-receipts')
  const labKey = PrivateKey.generateED25519()
  labAccountId = await createAccount(client, labKey, 3, 'probono:signer-test:lab')
  labClient = Client.forTestnet().setOperator(labAccountId, labKey)
  payeeAccountId = await createAccount(
    client,
    PrivateKey.generateED25519(),
    0,
    'probono:signer-test:payee',
  )
  donorA = await createAccount(client, donorAKey, 0, 'probono:signer-test:donor-a')
  donorB = await createAccount(client, donorBKey, 0, 'probono:signer-test:donor-b')
  settings = {
    policyKey,
    refundKey,
    grantsToken,
    maxOpenGrants: 50,
    maxOpenGrantsPerLab: 3,
    maxGrantsPerLabPerDay: 10,
    operatorAccountId: operator.operatorAccountId,
    facilitatorFeePayer: config.facilitator.feePayer,
    usdcTokenId: config.usdc.tokenId,
    requestTopicId,
    receiptTopicId,
    names: {
      source: 'file',
      path: writeProviderDirectory(join(runDir, 'providers.json'), {
        [NODE_1]: { account: payeeAccountId, status: 'active' },
      }),
    },
    perCallCap: null,
    mirrorNodeUrl: config.mirrorNodeUrl,
  }
  const { registry } = await openRegistryFromLedger({
    operatorAccountId: operator.operatorAccountId,
    policyPublicKeyHex: policyKey.publicKey.toStringRaw(),
    registry: new MemoryGrantRegistry(),
  })
  const reservations = await restoredReservations({ settings, registry })
  const log = (line: string) => console.log(`closing job: ${line}`)
  const wired = wireSigner({
    settings,
    registry,
    reservations,
    createAccount: hederaAccountCreator(client),
    prepareTransfer: transferPreparer(client, policyKey),
    publish: topicPublisher(client, receiptTopicId),
    submitReturn: returnSubmitter({
      client,
      keys: { policyKey, refundKey },
      operatorAccountId: operator.operatorAccountId,
      tokenId: config.usdc.tokenId,
    }),
    postClosed: async (message) => {
      await postMessage(client, requestTopicId, message)
    },
    startupDelaySeconds: 0,
    log,
  })
  server = createSignerServer(wired.server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  stopClosing = repeatEvery(wired.closing.tick, CLOSING_INTERVAL_MS, log)
  record('run', {
    labAccountId,
    payeeAccountId,
    donorA,
    donorB,
    requestTopicId,
    receiptTopicId,
    throwawayPolicyKey: policyKey.publicKey.toStringRaw(),
  })
  console.log(`evidence in ${evidencePath}`)
})

afterAll(async () => {
  stopClosing?.()
  await new Promise((resolve) => server?.close(resolve))
  const swept: Record<string, string> = {}
  for (const [account, key] of [
    [donorA, donorAKey],
    [donorB, donorBKey],
  ] as const) {
    if (!account) continue
    const response = await fetch(
      `${config.mirrorNodeUrl}/api/v1/accounts/${account}/tokens?token.id=${config.usdc.tokenId}`,
    )
    const balance = BigInt((await response.json()).tokens?.[0]?.balance ?? 0)
    if (balance > 0n)
      swept[account] = await sendUsdc(client, account, operator.operatorAccountId, balance, key)
  }
  record('sweptBackToOperator', swept)
  client?.close()
  labClient?.close()
})

describe('closing grants on testnet', () => {
  it(`accepts ${MAX_TOKEN_ADJUSTMENTS} token adjustments in one transfer and refuses one more`, async () => {
    const extra = []
    for (let index = 0; index < MAX_TOKEN_ADJUSTMENTS - 5; index += 1) {
      extra.push(
        await createAccount(client, PrivateKey.generateED25519(), 0, 'probono:signer-test:limit'),
      )
    }
    const recipients = [labAccountId, payeeAccountId, donorA, donorB, ...extra]
    const largest = await probeTransfer(recipients)
    const tooMany = await probeTransfer([...recipients, '0.0.1001'])
    record('limitProbe', { recipients, largest, tooMany })
    expect(largest).toMatchObject({ adjustments: MAX_TOKEN_ADJUSTMENTS, status: 'SUCCESS' })
    expect(tooMany).toMatchObject({
      adjustments: MAX_TOKEN_ADJUSTMENTS + 1,
      status: 'TOKEN_TRANSFER_LIST_SIZE_LIMIT_EXCEEDED',
    })
  })

  it('opens two grants, posts their requests and lets the donors fund them', async () => {
    closing = await openGrant()
    expiring = await openGrant()
    fundBy = Math.floor(Date.now() / 1000) + FUND_BY_DELAY_SECONDS
    const requests = {
      closing: await postMessage(
        labClient,
        settings.requestTopicId,
        grantRequest(closing, fundBy + 3_600),
      ),
      expiring: await postMessage(
        labClient,
        settings.requestTopicId,
        grantRequest(expiring, fundBy),
      ),
    }
    await sendUsdc(client, operator.operatorAccountId, donorA, DONOR_A_GIVES + EXPIRING_A)
    await sendUsdc(client, operator.operatorAccountId, donorB, DONOR_B_GIVES + EXPIRING_B)
    await waitFor(
      () => view(closing.grantId),
      (body) => body.state === 'open',
      'the request',
    )
    await waitFor(
      () => view(expiring.grantId),
      (body) => body.state === 'open',
      'the request',
    )
    const contributions = {
      closingA: await sendUsdc(client, donorA, closing.accountId, DONOR_A_GIVES, donorAKey),
      closingB: await sendUsdc(client, donorB, closing.accountId, DONOR_B_GIVES, donorBKey),
      expiringA: await sendUsdc(client, donorA, expiring.accountId, EXPIRING_A, donorAKey),
      expiringB: await sendUsdc(client, donorB, expiring.accountId, EXPIRING_B, donorBKey),
    }
    record('grants', { closing, expiring, fundBy, requests, contributions })
    const active = await waitFor(
      () => view(closing.grantId),
      (body) => body.state === 'active',
      'activation',
    )
    expect(active).toMatchObject({
      accepted: BUDGET.toString(),
      excess: DONOR_B_EXCESS.toString(),
    })
  })

  it('returns the excess on its own while the grant is still active', async () => {
    const body = await waitFor(
      () => view(closing.grantId),
      (current) =>
        returnsOfKind(current, 'excess').length > 0 && current.closing?.status === 'running',
      'the excess return',
    )
    record('excessReturned', body.returns)
    expect(body.state).toBe('active')
    expect(returnsOfKind(body, 'excess')).toEqual([
      expect.objectContaining({
        credits: [{ account: donorB, amount: DONOR_B_EXCESS.toString() }],
      }),
    ])
    expect(body.contributions.map((c: { owed: string }) => c.owed)).toEqual(['0', '0'])
  })

  it('pays for one call through the facilitator', async () => {
    const answer = await pay()
    expect(answer).toMatchObject({ status: 200, body: { approved: true } })
    paymentTransactionId = answer.body.transactionId
    const transaction = await countersign(answer.body.transaction, labGrantKey)
    const settled = await facilitator('/settle', transaction, UNIT_PRICE, payeeAccountId)
    expect(settled.body).toMatchObject({ success: true })
    const body = await waitFor(
      () => view(closing.grantId),
      (current) => current.spent === UNIT_PRICE.toString() && current.reserved === '0',
      'the payment on the ledger',
    )
    record('payment', { transactionId: paymentTransactionId, settle: settled.body })
    expect(body.state).toBe('active')
  })

  it('refunds the unspent part by share and closes once the lab posts its result', async () => {
    const result = await postMessage(labClient, settings.requestTopicId, {
      v: 1,
      type: 'grant.result',
      grantId: closing.grantId,
      resultUri: 'https://example.org/results/signer-closing-test',
      resultHash: 'f'.repeat(64),
    })
    const body = await waitFor(
      () => view(closing.grantId),
      (current) => current.state === 'closed',
      'the grant to close',
      LONG_WAIT_MS,
    )
    const closedOnFeed = await waitFor(
      () => closedMessages(closing.grantId),
      (messages) => messages.length > 0,
      'grant.closed on the scratch topic',
    )
    record('closed', { result: result.txId, view: body, closedOnFeed })
    expect(returnsOfKind(body, 'unspent')).toEqual([
      expect.objectContaining({
        credits: [
          { account: donorA, amount: REFUND_A.toString() },
          { account: donorB, amount: REFUND_B.toString() },
        ],
      }),
    ])
    expect(REFUND_A + REFUND_B).toBe(UNSPENT)
    expect(body).toMatchObject({
      spent: UNIT_PRICE.toString(),
      refunded: (DONOR_B_EXCESS + UNSPENT).toString(),
      balance: '0',
      checkHolds: true,
      conserving: true,
      closing: { status: 'closed', needsOperator: [] },
    })
    expect(
      body.contributions.map((c: { returned: string; owed: string }) => [c.returned, c.owed]),
    ).toEqual([
      [REFUND_A.toString(), '0'],
      [(DONOR_B_EXCESS + REFUND_B).toString(), '0'],
    ])
    expect(closedOnFeed).toHaveLength(1)
    expect(closedOnFeed[0]?.message).toMatchObject({
      spent: UNIT_PRICE.toString(),
      refunds: [
        { to: donorB, amount: DONOR_B_EXCESS.toString() },
        { to: donorA, amount: REFUND_A.toString() },
        { to: donorB, amount: REFUND_B.toString() },
      ],
    })
  })

  it('returns every contribution of an underfunded grant in full once its deadline passes', async () => {
    const body = await waitFor(
      () => view(expiring.grantId),
      (current) => current.closing?.status === 'closed',
      'the expired grant to be returned',
      LONG_WAIT_MS,
    )
    const closedOnFeed = await closedMessages(expiring.grantId)
    record('expired', { view: body, closedOnFeed })
    expect(body).toMatchObject({
      state: 'expired',
      spent: '0',
      refunded: (EXPIRING_A + EXPIRING_B).toString(),
      balance: '0',
      conserving: true,
    })
    expect(returnsOfKind(body, 'expired')).toEqual([
      expect.objectContaining({
        credits: [
          { account: donorA, amount: EXPIRING_A.toString() },
          { account: donorB, amount: EXPIRING_B.toString() },
        ],
      }),
    ])
    expect(closedOnFeed).toHaveLength(1)
    expect(closedOnFeed[0]?.message).toMatchObject({ spent: '0' })
  })

  it('makes no further transfer or message once both grants are done', async () => {
    await new Promise((resolve) => setTimeout(resolve, 3 * CLOSING_INTERVAL_MS))
    const closedView = await waitFor(
      () => view(closing.grantId),
      (body) => Array.isArray(body.returns),
      'the closed grant',
    )
    const expiredView = await waitFor(
      () => view(expiring.grantId),
      (body) => Array.isArray(body.returns),
      'the expired grant',
    )
    expect(closedView.returns).toHaveLength(2)
    expect(expiredView.returns).toHaveLength(1)
    expect(await closedMessages(closing.grantId)).toHaveLength(1)
    expect(await closedMessages(expiring.grantId)).toHaveLength(1)
  })
})
