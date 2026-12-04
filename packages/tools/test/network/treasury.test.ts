import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AccountCreateTransaction,
  AccountDeleteTransaction,
  AccountId,
  Client,
  Hbar,
  PrivateKey,
  TokenAssociateTransaction,
  TokenId,
  TopicCreateTransaction,
  TransferTransaction,
} from '@hiero-ledger/sdk'
import { config, readTopic, type TopicRead, type TreasurySwap } from '@probono/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadPayerAccount, type PayerAccount } from '../../src/account.ts'
import { hederaPoster, hederaSubmitter } from '../../src/hedera-post.ts'
import { lookupSwap, readAccountState } from '../../src/saucerswap.ts'
import {
  executeSwap,
  mirrorLedger,
  proposeSwap,
  type TreasuryDeps,
  treasuryQuote,
} from '../../src/treasury.ts'
import { parseTreasuryPolicy } from '../../src/treasury-policy.ts'

const HBAR = 100_000_000n
const OPERATOR_FLOOR = 320n * HBAR
const DONOR_HBAR = 4
const SWAP = HBAR / 2n

let operator: PayerAccount
let client: Client
let topicId: string
let donor: PayerAccount
let deps: TreasuryDeps
const evidence: Record<string, unknown> = {}

async function feedWith(sequence: number): Promise<TopicRead> {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const read = await readTopic({ topicId, fromSequence: 1 })
    if (read.messages.some((entry) => entry.sequenceNumber >= sequence)) return read
    await new Promise((resolve) => setTimeout(resolve, 2_000))
  }
  throw new Error(`sequence ${sequence} never showed on ${topicId}`)
}

async function untilMirrorShows(accountId: string): Promise<void> {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      await readAccountState(accountId)
      await mirrorLedger().usdcBalance(accountId)
      return
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 2_000))
    }
  }
  throw new Error(`the Mirror Node never showed ${accountId}`)
}

async function returnUsdc(): Promise<void> {
  const usdc = await mirrorLedger().usdcBalance(donor.accountId)
  if (usdc === 0n) return
  const token = TokenId.fromString(config.usdc.tokenId)
  const back = await new TransferTransaction()
    .addTokenTransfer(token, AccountId.fromString(donor.accountId), -usdc)
    .addTokenTransfer(token, AccountId.fromString(operator.accountId), usdc)
    .freezeWith(client)
    .sign(donor.privateKey)
  await (await back.execute(client)).getReceipt(client)
}

beforeAll(async () => {
  operator = await loadPayerAccount({
    AGENT_ACCOUNT_ID: process.env.HEDERA_OPERATOR_ID,
    AGENT_ACCOUNT_KEY: process.env.HEDERA_OPERATOR_KEY,
  })
  const before = await readAccountState(operator.accountId)
  if (before.tinybar < OPERATOR_FLOOR) {
    throw new Error('the operator holds less than 320 HBAR; not spending')
  }
  client = Client.forTestnet().setOperator(operator.accountId, operator.privateKey)
  const topic = await (
    await new TopicCreateTransaction().setTopicMemo('probono:swap-test').execute(client)
  ).getReceipt(client)
  topicId = String(topic.topicId)
  const key = PrivateKey.generateED25519()
  const created = await new AccountCreateTransaction()
    .setKeyWithoutAlias(key.publicKey)
    .setInitialBalance(new Hbar(DONOR_HBAR))
    .execute(client)
  const accountId = String((await created.getReceipt(client)).accountId)
  donor = { accountId, privateKey: key }
  const associate = await new TokenAssociateTransaction()
    .setAccountId(AccountId.fromString(accountId))
    .setTokenIds([TokenId.fromString(config.usdc.tokenId)])
    .freezeWith(client)
    .sign(key)
  await (await associate.execute(client)).getReceipt(client)
  await untilMirrorShows(accountId)
  evidence.topic = topicId
  evidence.donor = accountId
  deps = {
    donor,
    donorName: 'donor-swap-test.probono.eth',
    policy: parseTreasuryPolicy({
      maxSwapHbar: '25',
      maxDailyHbar: '50',
      maxSlippageBps: 100,
      maxDeviationBps: 1500,
      maxQuoteAgeSeconds: 120,
      minReserveHbar: '2',
      verifiedGrantsOnly: true,
    }),
    fundable: async () => [
      {
        grantId: 'grant-swap-network-test',
        gap: 30_000n,
        allowed: 30_000n,
        fundBy: 1_896_400_000,
        passed: true,
      },
    ],
    ledger: mirrorLedger(),
    readFeed: () => readTopic({ topicId, fromSequence: 1 }),
    post: hederaPoster(donor, topicId),
    submit: hederaSubmitter(donor),
    swapsPath: join(await mkdtemp(join(tmpdir(), 'probono-swap-net-')), 'swaps.json'),
  }
})

afterAll(async () => {
  if (!donor || !client) return
  try {
    await untilMirrorShows(donor.accountId)
    await new Promise((resolve) => setTimeout(resolve, 5_000))
    await returnUsdc()
  } finally {
    const removed = await new AccountDeleteTransaction()
      .setAccountId(AccountId.fromString(donor.accountId))
      .setTransferAccountId(AccountId.fromString(operator.accountId))
      .freezeWith(client)
      .sign(donor.privateKey)
    const receipt = await (await removed.execute(client)).getReceipt(client)
    evidence.deleted = String(receipt.status)
    console.log(JSON.stringify(evidence, null, 2))
    client.close()
  }
})

describe('the donor swap on testnet', () => {
  it('quotes, proposes, executes and publishes the USDC the ledger shows', async () => {
    const quote = await treasuryQuote(deps)
    expect(quote.usdcNeeded).toBe(30_000n)
    const proposed = await proposeSwap(
      { action: 'partial', amount: SWAP, reason: 'Part of the verified need, as a network test.' },
      deps,
    )
    evidence.approved = {
      decisionId: proposed.decisionId,
      verdict: proposed.verdict.verdict,
      txId: proposed.decision.txId,
    }
    expect(proposed.verdict.verdict).toBe('approved')
    await feedWith(proposed.decision.sequenceNumber)

    const executed = await executeSwap({ decisionId: proposed.decisionId }, deps)
    evidence.swap = {
      txId: executed.transactionId,
      usdcOut: String(executed.usdcOut),
      minOut: String(executed.minOut),
      published: executed.swap.txId,
    }
    expect(executed.usdcOut).toBeGreaterThanOrEqual(executed.minOut)

    const onLedger = await lookupSwap(executed.transactionId, donor.accountId, executed.minOut)
    expect(onLedger).toEqual({ found: true, result: 'SUCCESS', usdcOut: executed.usdcOut })
    const read = await feedWith(executed.swap.sequenceNumber)
    const published = read.messages.find((entry) => entry.message.type === 'treasury.swap')
      ?.message as TreasurySwap
    expect(published).toEqual({
      v: 1,
      type: 'treasury.swap',
      decisionId: proposed.decisionId,
      hbarIn: String(SWAP),
      usdcOut: String(executed.usdcOut),
      minOut: String(executed.minOut),
      txId: executed.transactionId,
    })
  })

  it('publishes a rejected proposal and a proposal to wait as valid decisions', async () => {
    const rejected = await proposeSwap(
      {
        action: 'full',
        amount: 3n * HBAR,
        reason: 'More than the verified need, as a network test.',
      },
      deps,
    )
    const waiting = await proposeSwap(
      { action: 'wait', amount: 0n, reason: 'Waiting, as a network test.' },
      deps,
    )
    evidence.rejected = {
      decisionId: rejected.decisionId,
      verdict: rejected.verdict.verdict,
      txId: rejected.decision.txId,
    }
    evidence.wait = { decisionId: waiting.decisionId, txId: waiting.decision.txId }
    expect(rejected.verdict).toMatchObject({ verdict: 'rejected', failedRule: 'verified_grants' })
    const read = await feedWith(waiting.decision.sequenceNumber)
    expect(read.rejected).toEqual([])
    const decisions = read.messages.filter((entry) => entry.message.type === 'treasury.decision')
    expect(decisions.map((entry) => entry.message)).toEqual([
      expect.objectContaining({ verdict: 'approved', action: 'partial' }),
      expect.objectContaining({ verdict: 'rejected', failedRule: 'verified_grants' }),
      expect.objectContaining({ verdict: 'approved', action: 'wait', amount: '0' }),
    ])
    expect(decisions.every((entry) => entry.payer === donor.accountId)).toBe(true)
  })
})
