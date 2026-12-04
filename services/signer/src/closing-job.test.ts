import { PrivateKey } from '@hiero-ledger/sdk'
import type { GrantClosed, TopicMessage } from '@probono/shared'
import { describe, expect, it, vi } from 'vitest'
import {
  contribution,
  DONOR_A,
  DONOR_B,
  DONOR_C,
  derive,
  FEE_PAYER,
  GRANT,
  GRANT_ID,
  LAB,
  OPERATOR,
  payment,
  posted,
  requested,
  resultPosted,
  returned,
} from '../test/support/closing.ts'
import { ENS_BLOCK, labSignature, PAYEE, paymentRequest, USDC } from '../test/support/payments.ts'
import {
  type ClosingJobDeps,
  closingJob,
  repeatEvery,
  type SubmittedReturn,
} from './closing-job.ts'
import type { UsdcTransfer } from './grant-state.ts'
import { paymentDesk } from './payments.ts'
import type { GrantRecord } from './registry.ts'
import { ReservationStore } from './reservations.ts'
import { oneAtATimePerKey, type PerKeyTurn } from './serialized.ts'

const START = 600
const STARTUP_DELAY = 136
const labKey = PrivateKey.generateED25519()
const record: GrantRecord = {
  grantId: GRANT_ID,
  accountId: GRANT,
  labGrantKey: labKey.publicKey.toStringRaw(),
  labAccountId: LAB,
}

const funded = [
  contribution(DONOR_A, 7_001n, 200),
  contribution(DONOR_B, 6_999n, 210),
  contribution(DONOR_C, 6_000n, 220),
  payment(10_000n, 300),
]

type Landing = { outcome: SubmittedReturn['outcome']; visibleAfter: number | null }

type Visible<T> = { item: T; at: number }

function gate() {
  let open = (): void => undefined
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  return { opened, open: () => open() }
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 10))
}

function world(
  options: { messages?: TopicMessage[]; landings?: Landing[]; transfers?: UsdcTransfer[] } = {},
) {
  let clock = START
  let counter = 0
  const transfers: Visible<UsdcTransfer>[] = (options.transfers ?? funded).map((item) => ({
    item,
    at: 0,
  }))
  const feed: Visible<TopicMessage>[] = (options.messages ?? [requested, resultPosted(500)]).map(
    (item) => ({ item, at: 0 }),
  )
  const landings = [...(options.landings ?? [])]
  const submitted: SubmittedReturn[] = []
  const posts: GrantClosed[] = []
  const logs: string[] = []
  let loads = 0
  let postFails = false
  let waitGate: Promise<void> | null = null

  const visible = <T>(entries: Visible<T>[]) =>
    entries.filter((entry) => entry.at <= clock).map((entry) => entry.item)
  const ledger = () =>
    derive({ transfers: visible(transfers), messages: visible(feed), now: clock })

  const deps = (overrides: Partial<ClosingJobDeps> = {}): ClosingJobDeps => ({
    grants: () => [record],
    loadLedger: async () => {
      loads += 1
      return ledger()
    },
    reservations: () => [],
    inTurn: oneAtATimePerKey(),
    submitReturn: async (_, step) => {
      counter += 1
      const transactionId = `${OPERATOR}-${clock}-${String(counter).padStart(9, '0')}`
      const landing = landings.shift() ?? { outcome: 'succeeded', visibleAfter: 0 }
      const result = { transactionId, lapsesAt: clock + 136, outcome: landing.outcome }
      submitted.push(result)
      if (landing.visibleAfter !== null) {
        const credits = step.credits.map((credit): [string, bigint] => [
          credit.account,
          credit.amount,
        ])
        const item = { ...returned(step.kind, credits, clock), transactionId }
        transfers.push({ item, at: clock + landing.visibleAfter })
      }
      return result
    },
    postClosed: async (message) => {
      posts.push(message)
      feed.push({ item: posted(message, OPERATOR, clock + 1), at: clock + 1 })
      if (postFails) throw new Error('the receipt did not arrive')
    },
    now: () => clock,
    wait: async (ms) => {
      if (waitGate) await waitGate
      clock += Math.ceil(ms / 1000)
    },
    log: (line) => {
      logs.push(line)
    },
    startupDelaySeconds: 0,
    confirmAttempts: 5,
    confirmIntervalMs: 1_000,
    ...overrides,
  })

  return {
    deps,
    ledger,
    submitted,
    posts,
    logs,
    loads: () => loads,
    advance: (seconds: number) => {
      clock += seconds
    },
    now: () => clock,
    failPosting: (fails: boolean) => {
      postFails = fails
    },
    holdWaits: (held: Promise<void> | null) => {
      waitGate = held
    },
  }
}

type World = ReturnType<typeof world>

const threeDonorCredits = [
  { account: DONOR_A, amount: 3_501n },
  { account: DONOR_B, amount: 3_499n },
  { account: DONOR_C, amount: 3_000n },
]

describe('closingJob', () => {
  it('does nothing until the startup delay has passed since it started', async () => {
    const w = world()
    const job = closingJob(w.deps({ startupDelaySeconds: STARTUP_DELAY }))
    await job.tick()
    w.advance(STARTUP_DELAY - 1)
    await job.tick()
    expect(w.loads()).toBe(0)
    w.advance(1)
    await job.tick()
    expect(w.submitted).toHaveLength(1)
  })

  it('refunds once, waits for the Mirror Node, then posts grant.closed once', async () => {
    const w = world({ landings: [{ outcome: 'succeeded', visibleAfter: 2 }] })
    const job = closingJob(w.deps())
    await job.tick()
    expect(w.submitted).toHaveLength(1)
    expect(w.ledger().contributionReturns.map((entry) => entry.returnedRefund)).toEqual([
      3_501n,
      3_499n,
      3_000n,
    ])
    expect(job.heldUntil(GRANT_ID)).toBeNull()
    await job.tick()
    await job.tick()
    await job.tick()
    expect(w.submitted).toHaveLength(1)
    expect(w.posts).toHaveLength(1)
    expect(w.posts[0]).toMatchObject({
      spent: '10000',
      refunds: [{ to: DONOR_A, amount: '3501' }, { to: DONOR_B }, { to: DONOR_C }],
    })
    expect(w.ledger()).toMatchObject({ state: 'closed', balance: 0n })
  })

  it('passes the exact step to the transfer it submits', async () => {
    const w = world()
    const steps: unknown[] = []
    const base = w.deps()
    const job = closingJob({
      ...base,
      submitReturn: (grant, step) => {
        steps.push(step)
        return base.submitReturn(grant, step)
      },
    })
    await job.tick()
    expect(steps).toEqual([
      { action: 'transfer', kind: 'unspent', credits: threeDonorCredits, total: 10_000n },
    ])
  })

  it('after an unknown outcome waits until the transfer lapses, then makes no second one', async () => {
    const w = world({ landings: [{ outcome: 'unknown', visibleAfter: 60 }] })
    const job = closingJob(w.deps())
    await job.tick()
    expect(job.heldUntil(GRANT_ID)).toBe(w.submitted[0]?.lapsesAt)
    const loadsAfterSubmit = w.loads()
    w.advance(100)
    await job.tick()
    expect(w.loads()).toBe(loadsAfterSubmit)
    w.advance(40)
    await job.tick()
    await job.tick()
    expect(w.submitted).toHaveLength(1)
    expect(w.posts).toHaveLength(1)
  })

  it('after an unknown outcome that never landed returns the money once it lapsed', async () => {
    const w = world({
      landings: [
        { outcome: 'unknown', visibleAfter: null },
        { outcome: 'succeeded', visibleAfter: 0 },
      ],
    })
    const job = closingJob(w.deps())
    await job.tick()
    w.advance(136)
    await job.tick()
    expect(w.submitted).toHaveLength(1)
    w.advance(1)
    await job.tick()
    expect(w.submitted).toHaveLength(2)
    expect(w.ledger().refunded).toBe(10_000n)
  })

  it('holds a grant whose transfer the Mirror Node shows only after the wait', async () => {
    const w = world({ landings: [{ outcome: 'succeeded', visibleAfter: 30 }] })
    const job = closingJob(w.deps())
    await job.tick()
    expect(job.heldUntil(GRANT_ID)).toBe(w.submitted[0]?.lapsesAt)
    w.advance(30)
    await job.tick()
    w.advance(136)
    await job.tick()
    await job.tick()
    expect(w.submitted).toHaveLength(1)
    expect(w.posts).toHaveLength(1)
  })

  it('after a restart makes no second transfer for one submitted before it', async () => {
    const w = world({ landings: [{ outcome: 'unknown', visibleAfter: 20 }] })
    await closingJob(w.deps()).tick()
    w.advance(1)
    const restarted = closingJob(w.deps({ startupDelaySeconds: STARTUP_DELAY }))
    w.advance(10)
    await restarted.tick()
    expect(w.submitted).toHaveLength(1)
    w.advance(STARTUP_DELAY)
    await restarted.tick()
    await restarted.tick()
    expect(w.submitted).toHaveLength(1)
    expect(w.posts).toHaveLength(1)
    expect(w.ledger().refunded).toBe(10_000n)
  })

  it('tries again on the next run after a transfer that reached consensus and failed', async () => {
    const w = world({
      landings: [
        { outcome: 'failed', visibleAfter: null },
        { outcome: 'succeeded', visibleAfter: 0 },
      ],
    })
    const job = closingJob(w.deps())
    await job.tick()
    expect(job.heldUntil(GRANT_ID)).toBeNull()
    await job.tick()
    expect(w.submitted.map((entry) => entry.outcome)).toEqual(['failed', 'succeeded'])
    expect(w.ledger().refunded).toBe(10_000n)
  })

  it('does not post grant.closed again after a post whose outcome is unknown', async () => {
    const w = world()
    const job = closingJob(w.deps())
    await job.tick()
    w.failPosting(true)
    await job.tick()
    expect(w.posts).toHaveLength(1)
    expect(job.heldUntil(GRANT_ID)).not.toBeNull()
    w.failPosting(false)
    w.advance(137)
    await job.tick()
    expect(w.posts).toHaveLength(1)
    expect(w.ledger().state).toBe('closed')
  })

  it('logs a grant that needs the operator once while the reason stays the same', async () => {
    const w = world({ messages: [requested] })
    const theft = { ...payment(1n, 310), transactionId: `${DONOR_C}-310-000000000` }
    const job = closingJob({
      ...w.deps(),
      loadLedger: async () =>
        derive({ transfers: [...funded, theft], messages: [requested], now: w.now() }),
    })
    await job.tick()
    await job.tick()
    expect(w.logs).toEqual([`${GRANT_ID} needs the operator: unexpected_debit`])
    expect(w.submitted).toHaveLength(0)
  })

  it('goes on with the other grants when one cannot be read', async () => {
    const w = world()
    const broken: GrantRecord = { ...record, grantId: 'grant-close-99' }
    const base = w.deps()
    const job = closingJob({
      ...base,
      grants: () => [broken, record],
      loadLedger: async (grant) => {
        if (grant.grantId === broken.grantId) throw new Error('mirror unavailable')
        return base.loadLedger(grant)
      },
    })
    await job.tick()
    expect(w.submitted).toHaveLength(1)
    expect(w.logs).toContain('closing grant-close-99 failed: mirror unavailable')
  })
})

describe('closing and payments for the same grant', () => {
  function desk(w: World, inTurn: PerKeyTurn, loads: string[]) {
    return paymentDesk({
      findGrant: (grantId) => (grantId === GRANT_ID ? record : undefined),
      loadLedger: async () => {
        loads.push('payment')
        return w.ledger()
      },
      reservations: new ReservationStore(),
      resolve: async () => ({ account: PAYEE, status: 'active', block: ENS_BLOCK }),
      prepareTransfer: () => {
        throw new Error('a closing grant must not be paid from')
      },
      publish: async () => undefined,
      now: w.now,
      usdcTokenId: USDC,
      facilitatorFeePayer: FEE_PAYER,
      perCallCap: null,
      log: () => undefined,
      inTurn,
    })
  }

  function ask(w: World, inTurn: PerKeyTurn, loads: string[] = []) {
    const request = paymentRequest({ grantId: GRANT_ID, requestedAt: w.now() })
    return desk(w, inTurn, loads)(request, labSignature(request, labKey))
  }

  it('refuses a payment from a grant past its spending deadline', async () => {
    const w = world({ messages: [requested] })
    w.advance(1_401)
    await expect(ask(w, oneAtATimePerKey())).resolves.toEqual({
      approved: false,
      reason: 'grant_past_spend_by',
    })
  })

  it('refuses a payment from a grant whose result is posted', async () => {
    const w = world()
    await expect(ask(w, oneAtATimePerKey())).resolves.toEqual({
      approved: false,
      reason: 'grant_result_posted',
    })
  })

  it('refuses a payment from a grant that expired', async () => {
    const w = world({ messages: [requested], transfers: [contribution(DONOR_A, 5_000n, 200)] })
    w.advance(500)
    expect(w.ledger().state).toBe('expired')
    await expect(ask(w, oneAtATimePerKey())).resolves.toEqual({
      approved: false,
      reason: 'grant_not_active',
    })
  })

  it('does not start a closing step while a payment decision for the grant is in progress', async () => {
    const w = world()
    const inTurn = oneAtATimePerKey()
    const order: string[] = []
    const decision = gate()
    const deciding = inTurn(GRANT_ID, async () => {
      order.push('payment starts')
      await decision.opened
      order.push('payment ends')
    })
    const base = w.deps({ inTurn })
    const ticking = closingJob({
      ...base,
      loadLedger: async (grant) => {
        order.push('closing reads the ledger')
        return base.loadLedger(grant)
      },
    }).tick()
    await settle()
    expect(order).toEqual(['payment starts'])
    decision.open()
    await Promise.all([deciding, ticking])
    expect(order.slice(0, 3)).toEqual([
      'payment starts',
      'payment ends',
      'closing reads the ledger',
    ])
  })

  it('does not decide a payment while a closing step for the grant is in progress', async () => {
    const w = world({ landings: [{ outcome: 'succeeded', visibleAfter: 2 }] })
    const inTurn = oneAtATimePerKey()
    const loads: string[] = []
    const confirming = gate()
    w.holdWaits(confirming.opened)
    const ticking = closingJob(w.deps({ inTurn })).tick()
    await settle()
    expect(w.submitted).toHaveLength(1)
    const answering = ask(w, inTurn, loads)
    await settle()
    expect(loads).toEqual([])
    w.holdWaits(null)
    confirming.open()
    await ticking
    await expect(answering).resolves.toMatchObject({ approved: false })
    expect(loads).toEqual(['payment'])
  })
})

describe('repeatEvery', () => {
  it('runs the task after each interval, never two at once, until stopped', async () => {
    vi.useFakeTimers()
    try {
      let running = 0
      let most = 0
      let runs = 0
      const slow = gate()
      const stop = repeatEvery(async () => {
        running += 1
        most = Math.max(most, running)
        runs += 1
        if (runs === 1) await slow.opened
        running -= 1
      }, 1_000)
      await vi.advanceTimersByTimeAsync(999)
      expect(runs).toBe(0)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(runs).toBe(1)
      slow.open()
      await vi.advanceTimersByTimeAsync(2_000)
      expect(runs).toBe(3)
      stop()
      await vi.advanceTimersByTimeAsync(5_000)
      expect(runs).toBe(3)
      expect(most).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps going after a run that fails', async () => {
    vi.useFakeTimers()
    try {
      let runs = 0
      const stop = repeatEvery(async () => {
        runs += 1
        throw new Error('boom')
      }, 1_000)
      await vi.advanceTimersByTimeAsync(3_000)
      stop()
      expect(runs).toBe(3)
    } finally {
      vi.useRealTimers()
    }
  })
})
