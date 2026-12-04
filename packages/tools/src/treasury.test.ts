import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PrivateKey, Transaction } from '@hiero-ledger/sdk'
import {
  type Message,
  type TopicMessage,
  type TreasuryDecision,
  type TreasurySwap,
  toMirrorTxId,
  validateMessage,
} from '@probono/shared'
import { beforeEach, describe, expect, it } from 'vitest'
import { ToolsError, type ToolsReasonCode } from './errors.ts'
import type { SwapOutcome } from './saucerswap.ts'
import { readSwaps } from './swap-record.ts'
import {
  executeSwap,
  proposeSwap,
  type TreasuryDeps,
  type TreasuryLedger,
  treasuryQuote,
} from './treasury.ts'
import { policyHash, type TreasuryPolicy } from './treasury-policy.ts'

const HBAR = 100_000_000n
const DONOR = '0.0.8008'
const STRANGER = '0.0.9009'
const PRICE = 45_000n

const policy: TreasuryPolicy = {
  maxSwap: 25n * HBAR,
  maxDaily: 50n * HBAR,
  maxSlippageBps: 100,
  maxDeviationBps: 500,
  maxQuoteAgeSeconds: 60,
  minReserve: 2n * HBAR,
  verifiedGrantsOnly: true,
}

type SubmitMode = 'settles' | 'lost' | 'refused-on-ledger'

let clock: { t: number }
let feed: TopicMessage[]
let outcomes: Map<string, SwapOutcome>
let submitted: string[]
let submitMode: SubmitMode
let received: bigint
let hbarBalance: bigint
let ledgerSwapped: bigint
let swapsPath: string

function post(payer: string) {
  return async (message: Message) => {
    const sequenceNumber = feed.length + 1
    const seconds = Math.floor(clock.t / 1_000)
    feed.push({ sequenceNumber, consensusTimestamp: `${seconds}.000000001`, payer, message })
    return { txId: `${payer}-${seconds}-000000001`, sequenceNumber }
  }
}

const ledger: TreasuryLedger = {
  quoteUsdcOut: async (tinybar) => (tinybar * PRICE) / HBAR,
  quoteHbarIn: async (usdc) => (usdc * HBAR) / PRICE + 1n,
  exchangeRate: async () => ({ centEquivalent: 140_486, hbarEquivalent: 30_000 }),
  account: async () => ({
    tinybar: hbarBalance,
    evmAddress: '0x0000000000000000000000000000000000001f48',
  }),
  usdcBalance: async () => 0n,
  swappedSince: async () => ledgerSwapped,
  lookupSwap: async (transactionId) => outcomes.get(transactionId) ?? { found: false },
}

function deps(overrides: Partial<TreasuryDeps> = {}): TreasuryDeps {
  return {
    donor: { accountId: DONOR, privateKey: PrivateKey.generateED25519() },
    donorName: 'donor-a.probono.eth',
    policy,
    fundable: async () => [
      {
        grantId: 'grant-0123456789abcdef',
        gap: 200_000n,
        allowed: 100_000n,
        fundBy: 1_896_400_000,
        passed: true,
      },
    ],
    ledger,
    readFeed: async () => ({ messages: [...feed], rejected: [], nextSequence: feed.length + 1 }),
    post: post(DONOR),
    submit: async (bytes) => {
      const transactionId = toMirrorTxId(String(Transaction.fromBytes(bytes).transactionId))
      submitted.push(transactionId)
      if (submitMode === 'lost') throw new TypeError('fetch failed')
      const settles = submitMode === 'settles'
      outcomes.set(transactionId, {
        found: true,
        result: settles ? 'SUCCESS' : 'CONTRACT_REVERT_EXECUTED',
        usdcOut: settles ? received : 0n,
      })
    },
    swapsPath,
    now: () => clock.t,
    sleep: async (ms) => {
      clock.t += ms
    },
    ...overrides,
  }
}

function onFeed<T extends Message['type']>(type: T) {
  return feed.map((entry) => entry.message).filter((message) => message.type === type)
}

function decisions(): TreasuryDecision[] {
  return onFeed('treasury.decision') as TreasuryDecision[]
}

function swaps(): TreasurySwap[] {
  return onFeed('treasury.swap') as TreasurySwap[]
}

async function refusal(run: Promise<unknown>): Promise<ToolsError> {
  const error = await run.then(
    () => undefined,
    (caught: unknown) => caught,
  )
  if (!(error instanceof ToolsError)) throw new Error(`expected a ToolsError, got ${String(error)}`)
  return error
}

async function approved(current = deps()): Promise<string> {
  const proposed = await proposeSwap(
    { action: 'full', amount: 2n * HBAR, reason: 'Fund the verified grant.' },
    current,
  )
  expect(proposed.verdict.verdict).toBe('approved')
  return proposed.decisionId
}

beforeEach(async () => {
  clock = { t: Date.now() }
  feed = []
  outcomes = new Map()
  submitted = []
  submitMode = 'settles'
  received = 89_500n
  hbarBalance = 20n * HBAR
  ledgerSwapped = 0n
  swapsPath = join(await mkdtemp(join(tmpdir(), 'probono-swaps-')), 'swaps.json')
})

describe('treasuryQuote', () => {
  it('gathers the balances, the verified need, a quote for it and the reference', async () => {
    const quote = await treasuryQuote(deps())
    expect(quote.usdcNeeded).toBe(100_000n)
    expect(quote.hbarForNeed).toBe(222_222_223n)
    expect(quote.inputs.quote).toMatchObject({ hbarIn: 222_222_223n, usdcOut: 100_000n })
    expect(quote.inputs.hbarBalance).toBe(20n * HBAR)
    expect(quote.referenceUsdcOut).toBe(104_063n)
  })
})

describe('proposeSwap', () => {
  it('publishes an approved proposal as a valid treasury.decision with the hashes', async () => {
    const proposed = await proposeSwap(
      { action: 'full', amount: 2n * HBAR, reason: 'Fund the verified grant.' },
      deps(),
    )
    expect(proposed.verdict).toEqual({ verdict: 'approved', minOut: 89_100n })
    const [decision] = decisions()
    expect(validateMessage(decision)).toMatchObject({ ok: true })
    expect(decision).toMatchObject({
      decisionId: proposed.decisionId,
      donor: 'donor-a.probono.eth',
      policyHash: policyHash(policy),
      quote: { hbarIn: '200000000', usdcOut: '90000' },
      slippageLimit: 100,
      action: 'full',
      amount: '200000000',
      verdict: 'approved',
    })
    expect(decision).not.toHaveProperty('failedRule')
    expect(decision?.inputsHash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('publishes a rejected proposal with the rule that failed', async () => {
    hbarBalance = 3n * HBAR
    const proposed = await proposeSwap(
      { action: 'full', amount: 2n * HBAR, reason: 'Fund the verified grant.' },
      deps(),
    )
    expect(proposed.verdict).toMatchObject({ verdict: 'rejected', failedRule: 'hbar_reserve' })
    const [decision] = decisions()
    expect(validateMessage(decision)).toMatchObject({ ok: true })
    expect(decision).toMatchObject({ verdict: 'rejected', failedRule: 'hbar_reserve' })
  })

  it('publishes a proposal to wait', async () => {
    const proposed = await proposeSwap(
      { action: 'wait', amount: 0n, reason: 'The price is far from the reference.' },
      deps(),
    )
    expect(proposed.verdict).toEqual({ verdict: 'approved', minOut: 0n })
    expect(validateMessage(decisions()[0])).toMatchObject({ ok: true })
    expect(decisions()[0]).toMatchObject({ action: 'wait', amount: '0', verdict: 'approved' })
  })

  it('refuses a proposal without a reason before publishing anything', async () => {
    const error = await refusal(proposeSwap({ action: 'full', amount: HBAR, reason: '  ' }, deps()))
    expect(error.reason).toBe('request_invalid')
    expect(feed).toHaveLength(0)
  })
})

describe('executeSwap', () => {
  it('swaps the approved amount with the decision minimum and publishes what the ledger shows', async () => {
    const current = deps()
    const decisionId = await approved(current)
    const executed = await executeSwap({ decisionId }, current)
    expect(executed).toMatchObject({ hbarIn: 2n * HBAR, usdcOut: 89_500n, minOut: 89_100n })
    expect(submitted).toEqual([executed.transactionId])
    const [swap] = swaps()
    expect(validateMessage(swap)).toMatchObject({ ok: true })
    expect(swap).toEqual({
      v: 1,
      type: 'treasury.swap',
      decisionId,
      hbarIn: '200000000',
      usdcOut: '89500',
      minOut: '89100',
      txId: executed.transactionId,
    })
    expect((await readSwaps(swapsPath))[0]).toMatchObject({
      status: 'confirmed',
      usdcOut: 89_500n,
      published: true,
    })
  })

  it('holds the amount through reserve before anything is signed', async () => {
    const current = deps()
    const decisionId = await approved(current)
    const reserve = () => {
      throw new ToolsError('over_max_amount', 'no room')
    }
    const error = await refusal(executeSwap({ decisionId, reserve }, current))
    expect(error.reason).toBe('over_max_amount')
    expect(submitted).toHaveLength(0)
    expect(await readSwaps(swapsPath)).toHaveLength(0)
  })

  const refusals: [ToolsReasonCode, (current: TreasuryDeps) => Promise<string>][] = [
    ['decision_unknown', async () => 'swap-0000000000000000'],
    ['decision_not_ours', (current) => approved({ ...current, post: post(STRANGER) })],
    [
      'decision_rejected',
      async (current) => {
        hbarBalance = 3n * HBAR
        const proposed = await proposeSwap(
          { action: 'full', amount: 2n * HBAR, reason: 'Fund it.' },
          current,
        )
        hbarBalance = 20n * HBAR
        return proposed.decisionId
      },
    ],
    [
      'decision_not_a_swap',
      async (current) =>
        (await proposeSwap({ action: 'skip', amount: 0n, reason: 'Nothing verified.' }, current))
          .decisionId,
    ],
    [
      'decision_stale',
      async (current) => {
        const decisionId = await approved(current)
        clock.t += 61_000
        return decisionId
      },
    ],
    [
      'decision_executed',
      async (current) => {
        const decisionId = await approved(current)
        await executeSwap({ decisionId }, current)
        return decisionId
      },
    ],
    [
      'policy_changed',
      (current) => approved({ ...current, policy: { ...policy, maxSlippageBps: 50 } }),
    ],
    [
      'swap_pending',
      async (current) => {
        submitMode = 'lost'
        const first = await approved(current)
        await refusal(executeSwap({ decisionId: first }, current))
        submitMode = 'settles'
        return approved(current)
      },
    ],
    [
      'swap_limit_exceeded',
      async (current) => {
        const decisionId = await approved(current)
        ledgerSwapped = 49n * HBAR
        return decisionId
      },
    ],
  ]

  it.each(refusals)('refuses with %s', async (code, arrange) => {
    const current = deps()
    const decisionId = await arrange(current)
    const before = submitted.length
    const error = await refusal(executeSwap({ decisionId }, current))
    expect(error.reason).toBe(code)
    expect(submitted.length).toBe(before)
  })

  it('reports a swap the ledger refused as swap_failed, with nothing moved but the fee', async () => {
    submitMode = 'refused-on-ledger'
    const current = deps()
    const decisionId = await approved(current)
    const error = await refusal(executeSwap({ decisionId }, current))
    expect(error.reason).toBe('swap_failed')
    expect(error.amount).toBeUndefined()
    expect(error.transactionId).toBe(submitted[0])
    expect(swaps()).toHaveLength(0)
    expect((await readSwaps(swapsPath))[0]?.status).toBe('failed')
  })

  it('swaps once when the outcome was unknown and the ledger shows the swap later', async () => {
    submitMode = 'lost'
    const current = deps()
    const decisionId = await approved(current)
    const unknown = await refusal(executeSwap({ decisionId }, current))
    expect(unknown.reason).toBe('swap_unconfirmed')
    expect(unknown.amount).toBe(2n * HBAR)
    const transactionId = unknown.transactionId ?? ''
    expect(new Set(submitted)).toEqual(new Set([transactionId]))
    expect((await readSwaps(swapsPath))[0]).toMatchObject({ status: 'pending', transactionId })

    const quote = await treasuryQuote(current)
    expect(quote.swapped.pending).toBe(2n * HBAR)
    expect(quote.inputs.swapped24h).toBe(2n * HBAR)

    outcomes.set(transactionId, { found: true, result: 'SUCCESS', usdcOut: 89_300n })
    const again = await refusal(executeSwap({ decisionId }, current))
    expect(again.reason).toBe('decision_executed')
    expect(new Set(submitted)).toEqual(new Set([transactionId]))
    expect(swaps()).toEqual([
      {
        v: 1,
        type: 'treasury.swap',
        decisionId,
        hbarIn: '200000000',
        usdcOut: '89300',
        minOut: '89100',
        txId: transactionId,
      },
    ])
    expect((await readSwaps(swapsPath))[0]).toMatchObject({
      status: 'confirmed',
      usdcOut: 89_300n,
      published: true,
    })
  })

  it('counts the published swaps when the ledger shows less', async () => {
    const current = deps()
    await executeSwap({ decisionId: await approved(current) }, current)
    const quote = await treasuryQuote(current)
    expect(quote.swapped).toMatchObject({
      ledger: 0n,
      published: 2n * HBAR,
      pending: 0n,
      counted: 2n * HBAR,
    })
  })
})
