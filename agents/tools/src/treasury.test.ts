import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ContractExecuteTransaction, PrivateKey, Transaction } from '@hiero-ledger/sdk'
import {
  type Message,
  type TopicMessage,
  type TreasuryDecision,
  type TreasurySwap,
  toMirrorTxId,
  validateMessage,
} from '@probono/shared'
import { beforeEach, describe, expect, it } from 'vitest'
import { fakeLedger, HBAR } from '../test/support/treasury-ledger.ts'
import { ToolsError, type ToolsReasonCode } from './errors.ts'
import { MIRROR_TRIES } from './mirror.ts'
import type { SwapOutcome } from './saucerswap.ts'
import { readSwaps } from './swap-record.ts'
import {
  DECISION_POLL_MS,
  DECISION_WAIT_MS,
  executeSwap,
  mirrorLedger,
  proposeSwap,
  SWAP_PENDING_GRACE_MS,
  type TreasuryDeps,
  treasuryQuote,
} from './treasury.ts'
import { policyHash, type TreasuryPolicy } from './treasury-policy.ts'

const DONOR = '0.0.8008'
const STRANGER = '0.0.9009'

const policy: TreasuryPolicy = {
  maxSwap: 25n * HBAR,
  maxDaily: 50n * HBAR,
  maxSlippageBps: 100,
  maxDeviationBps: 500,
  maxQuoteAgeSeconds: 60,
  minReserve: 2n * HBAR,
  verifiedGrantsOnly: true,
}

type SubmitMode = 'settles' | 'lost' | 'refused-on-ledger' | 'untrusted'

let clock: { t: number }
let feed: TopicMessage[]
let outcomes: Map<string, SwapOutcome>
let submitted: string[]
let submitMode: SubmitMode
let received: bigint
let hbarBalance: bigint
let ledgerSwapped: bigint
let swapsPath: string
let lookups: { transactionId: string; minOut: bigint }[]
let mirrorDown: Set<string>
let swapPostsToFail: number
let fundableCalls: number[]

function post(payer: string) {
  return async (message: Message) => {
    if (message.type === 'treasury.swap' && swapPostsToFail > 0) {
      swapPostsToFail -= 1
      throw new Error('the topic is not answering')
    }
    const sequenceNumber = feed.length + 1
    const seconds = Math.floor(clock.t / 1_000)
    feed.push({ sequenceNumber, consensusTimestamp: `${seconds}.000000001`, payer, message })
    return { txId: `${payer}-${seconds}-000000001`, sequenceNumber }
  }
}

const ledger = fakeLedger({
  account: async () => ({
    tinybar: hbarBalance,
    evmAddress: '0x0000000000000000000000000000000000001f48',
  }),
  swappedSince: async () => ledgerSwapped,
  lookupSwap: async (transactionId, _accountId, minOut) => {
    lookups.push({ transactionId, minOut })
    if (mirrorDown.has(transactionId)) {
      throw new ToolsError('mirror_error', 'the Mirror Node cannot vouch for this swap')
    }
    return outcomes.get(transactionId) ?? { found: false }
  },
})

function deps(overrides: Partial<TreasuryDeps> = {}): TreasuryDeps {
  return {
    donor: { accountId: DONOR, privateKey: PrivateKey.generateED25519() },
    donorName: 'donor-a.probono.eth',
    policy,
    fundable: async (nowSeconds) => {
      fundableCalls.push(nowSeconds)
      return [
        {
          grantId: 'grant-0123456789abcdef',
          gap: 200_000n,
          allowed: 100_000n,
          fundBy: 1_896_400_000,
          passed: true,
        },
      ]
    },
    ledger,
    readFeed: async () => ({ messages: [...feed], rejected: [], nextSequence: feed.length + 1 }),
    post: post(DONOR),
    submit: async (bytes) => {
      const transactionId = toMirrorTxId(String(Transaction.fromBytes(bytes).transactionId))
      submitted.push(transactionId)
      if (submitMode === 'lost') throw new TypeError('fetch failed')
      if (submitMode === 'untrusted') {
        mirrorDown.add(transactionId)
        return
      }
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
  lookups = []
  mirrorDown = new Set()
  swapPostsToFail = 0
  fundableCalls = []
})

async function lostSwap(current: TreasuryDeps): Promise<string> {
  submitMode = 'lost'
  const decisionId = await approved(current)
  const unknown = await refusal(executeSwap({ decisionId }, current))
  expect(unknown.reason).toBe('swap_unconfirmed')
  submitMode = 'settles'
  return unknown.transactionId ?? ''
}

async function pastGrace(transactionId: string): Promise<void> {
  const entry = (await readSwaps(swapsPath)).find((swap) => swap.transactionId === transactionId)
  clock.t = (entry?.lapsesAt ?? 0) * 1_000 + SWAP_PENDING_GRACE_MS + 1_000
}

describe('treasuryQuote', () => {
  it('gathers the balances, the verified need, a quote for it and the reference', async () => {
    const quote = await treasuryQuote(deps())
    expect(quote.usdcNeeded).toBe(100_000n)
    expect(quote.hbarForNeed).toBe(222_222_223n)
    expect(quote.inputs.quote).toMatchObject({ hbarIn: 222_222_223n, usdcOut: 100_000n })
    expect(quote.inputs.hbarBalance).toBe(20n * HBAR)
    expect(quote.referenceUsdcOut).toBe(104_063n)
  })

  it('asks for the verified requests with the injected clock', async () => {
    clock.t = 1_796_500_000_500
    await treasuryQuote(deps())
    expect(fundableCalls).toEqual([1_796_500_000])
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

  it('publishes no decision when the verification cannot be read', async () => {
    const fundable = async () => {
      throw new ToolsError('mirror_error', 'the Mirror Node is down')
    }
    const run = proposeSwap(
      { action: 'full', amount: 2n * HBAR, reason: 'Fund the verified grant.' },
      deps({ fundable }),
    )
    expect((await refusal(run)).reason).toBe('mirror_error')
    expect(feed).toHaveLength(0)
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
      'decision_not_a_swap',
      async (current) =>
        (await proposeSwap({ action: 'wait', amount: 0n, reason: 'Later.' }, current)).decisionId,
    ],
    [
      'decision_rejected',
      async (current) => {
        const decisionId = await approved(current)
        const decision = feed.find(
          (entry) =>
            entry.message.type === 'treasury.decision' && entry.message.decisionId === decisionId,
        )?.message as TreasuryDecision
        feed.length = 0
        feed.push({
          sequenceNumber: 1,
          consensusTimestamp: `${Math.floor(clock.t / 1_000)}.000000001`,
          payer: DONOR,
          message: { ...decision, quote: { ...decision.quote, hbarIn: '100' } },
        })
        return decisionId
      },
    ],
    [
      'swap_limit_exceeded',
      async (current) => {
        const decisionId = await approved(current)
        hbarBalance = 3n * HBAR
        return decisionId
      },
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

  function laggingFeed(hiddenReads: number): {
    reads: () => number
    readFeed: TreasuryDeps['readFeed']
  } {
    let reads = 0
    return {
      reads: () => reads,
      readFeed: async () => {
        reads += 1
        const shown =
          reads <= hiddenReads
            ? feed.filter((entry) => entry.message.type !== 'treasury.decision')
            : [...feed]
        return { messages: shown, rejected: [], nextSequence: feed.length + 1 }
      },
    }
  }

  it('swaps without waiting when the decision is on the feed from the first read', async () => {
    const decisionId = await approved()
    const lagging = laggingFeed(0)
    const before = clock.t
    const executed = await executeSwap({ decisionId }, deps({ readFeed: lagging.readFeed }))
    expect(executed.decisionId).toBe(decisionId)
    expect(lagging.reads()).toBe(1)
    expect(clock.t).toBe(before)
  })

  it('waits for a decision the Mirror Node does not show yet, then swaps', async () => {
    const decisionId = await approved()
    const lagging = laggingFeed(1)
    const before = clock.t
    const executed = await executeSwap({ decisionId }, deps({ readFeed: lagging.readFeed }))
    expect(executed).toMatchObject({ decisionId, hbarIn: 2n * HBAR, usdcOut: 89_500n })
    expect(submitted).toEqual([executed.transactionId])
    expect(lagging.reads()).toBe(2)
    expect(clock.t - before).toBe(DECISION_POLL_MS)
  })

  it('refuses with decision_unknown once a decision has not appeared for the whole wait', async () => {
    await approved()
    const lagging = laggingFeed(Number.POSITIVE_INFINITY)
    const before = clock.t
    const error = await refusal(
      executeSwap({ decisionId: 'swap-0000000000000000' }, deps({ readFeed: lagging.readFeed })),
    )
    expect(error.reason).toBe('decision_unknown')
    expect(clock.t - before).toBe(DECISION_WAIT_MS)
    expect(lagging.reads()).toBe(DECISION_WAIT_MS / DECISION_POLL_MS + 1)
    expect(submitted).toHaveLength(0)
    expect(await readSwaps(swapsPath)).toHaveLength(0)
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

  it('writes the decision minimum into the signed router call, so the router refuses any output below it', async () => {
    submitMode = 'refused-on-ledger'
    const signed: Uint8Array[] = []
    const base = deps()
    const current = deps({
      submit: async (bytes) => {
        signed.push(bytes)
        await base.submit(bytes)
      },
    })
    const decisionId = await approved(current)
    const error = await refusal(executeSwap({ decisionId }, current))
    expect(error.reason).toBe('swap_failed')
    const call = Transaction.fromBytes(signed[0] ?? new Uint8Array()) as ContractExecuteTransaction
    expect(call).toBeInstanceOf(ContractExecuteTransaction)
    const parameters = Buffer.from(call.functionParameters ?? new Uint8Array()).toString('hex')
    expect(BigInt(`0x${parameters.slice(8, 72)}`)).toBe(89_100n)
    expect(call.payableAmount?.toTinybars().toString()).toBe((2n * HBAR).toString())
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

  it('keeps a swap pending when the Mirror Node cannot vouch for its output', async () => {
    submitMode = 'untrusted'
    const current = deps()
    const decisionId = await approved(current)
    const error = await refusal(executeSwap({ decisionId }, current))
    expect(error.reason).toBe('mirror_error')
    expect(error.amount).toBe(2n * HBAR)
    expect(error.transactionId).toBe(submitted[0])
    expect(lookups.every((lookup) => lookup.minOut === 89_100n)).toBe(true)
    expect((await readSwaps(swapsPath))[0]).toMatchObject({ status: 'pending', usdcOut: null })
    expect(swaps()).toHaveLength(0)
  })

  it('submits a signed swap exactly once when every read after signing times out', async () => {
    const reads = {
      fetch: ((_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_, fail) => {
          init?.signal?.addEventListener('abort', () => fail(init.signal?.reason))
        })) as typeof fetch,
      timeoutMs: 5,
      mirrorTries: MIRROR_TRIES,
      sleep: async () => {},
    }
    const timingOut = fakeLedger({
      ...ledger,
      lookupSwap: (transactionId, accountId, minOut) =>
        mirrorLedger(reads).lookupSwap(transactionId, accountId, minOut),
    })
    const current = deps({
      ledger: timingOut,
      submit: async (bytes) => {
        submitted.push(toMirrorTxId(String(Transaction.fromBytes(bytes).transactionId)))
      },
    })
    const decisionId = await approved(current)
    const error = await refusal(executeSwap({ decisionId }, current))
    expect(error.reason).toBe('mirror_error')
    expect(submitted).toHaveLength(1)
    expect(error.transactionId).toBe(submitted[0])
    expect((await readSwaps(swapsPath))[0]).toMatchObject({ status: 'pending' })
  })

  it('publishes an earlier swap whose message failed before making the next swap', async () => {
    swapPostsToFail = 1
    const current = deps()
    const first = await approved(current)
    const failed = await refusal(executeSwap({ decisionId: first }, current))
    expect(failed.reason).toBe('post_failed')
    expect(failed.amount).toBe(2n * HBAR)
    const earlier = failed.transactionId
    expect((await readSwaps(swapsPath))[0]).toMatchObject({ status: 'confirmed', published: false })

    await executeSwap({ decisionId: await approved(current) }, current)
    expect(swaps().filter((swap) => swap.txId === earlier)).toHaveLength(1)
    expect(swaps()).toHaveLength(2)
    expect((await readSwaps(swapsPath)).every((swap) => swap.published)).toBe(true)
  })

  it('does not publish an earlier swap twice when its message is already on the feed', async () => {
    swapPostsToFail = 1
    const current = deps()
    const first = await approved(current)
    const earlier = (await refusal(executeSwap({ decisionId: first }, current))).transactionId ?? ''
    feed.push({
      sequenceNumber: feed.length + 1,
      consensusTimestamp: `${Math.floor(clock.t / 1_000)}.000000001`,
      payer: DONOR,
      message: {
        v: 1,
        type: 'treasury.swap',
        decisionId: first,
        hbarIn: '200000000',
        usdcOut: '89500',
        minOut: '89100',
        txId: earlier,
      },
    })
    await executeSwap({ decisionId: await approved(current) }, current)
    expect(swaps().filter((swap) => swap.txId === earlier)).toHaveLength(1)
  })

  it('refuses a new swap while an earlier swap message cannot be published', async () => {
    swapPostsToFail = 99
    const current = deps()
    const earlier = (await refusal(executeSwap({ decisionId: await approved(current) }, current)))
      .transactionId
    const refused = await refusal(executeSwap({ decisionId: await approved(current) }, current))
    expect(refused.reason).toBe('swap_unpublished')
    expect(refused.transactionId).toBe(earlier)
    expect(submitted).toHaveLength(1)
  })

  it('lets a new swap through once a lost swap is past its grace period', async () => {
    const current = deps()
    const lost = await lostSwap(current)
    await pastGrace(lost)
    await executeSwap({ decisionId: await approved(current) }, current)
    const record = await readSwaps(swapsPath)
    expect(record.find((swap) => swap.transactionId === lost)?.status).toBe('failed')
    expect(record.filter((swap) => swap.status === 'confirmed')).toHaveLength(1)
  })

  it('keeps blocking while the Mirror Node cannot be read for a lost swap, even past its grace', async () => {
    const current = deps()
    const lost = await lostSwap(current)
    mirrorDown.add(lost)
    await pastGrace(lost)
    const refused = await refusal(executeSwap({ decisionId: await approved(current) }, current))
    expect(refused.reason).toBe('swap_pending')
    expect((await readSwaps(swapsPath))[0]?.status).toBe('pending')
  })

  it('settles a lost swap the ledger later shows as refused, and swaps again', async () => {
    const current = deps()
    const lost = await lostSwap(current)
    outcomes.set(lost, { found: true, result: 'CONTRACT_REVERT_EXECUTED', usdcOut: 0n })
    await executeSwap({ decisionId: await approved(current) }, current)
    expect((await readSwaps(swapsPath)).find((swap) => swap.transactionId === lost)?.status).toBe(
      'failed',
    )
  })

  it('swaps once when the same decision is executed twice at the same time', async () => {
    const current = deps()
    const decisionId = await approved(current)
    const results = await Promise.allSettled([
      executeSwap({ decisionId }, current),
      executeSwap({ decisionId }, current),
    ])
    expect(new Set(submitted).size).toBe(1)
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    const rejected = results.find((result) => result.status === 'rejected')
    expect((rejected as PromiseRejectedResult).reason).toMatchObject({
      reason: 'decision_executed',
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
