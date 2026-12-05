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
  FUND_BY,
  GRANT,
  GRANT_ID,
  grantBalance,
  LAB,
  OPERATOR,
  payment,
  posted,
  requested,
  resultPosted,
  returnOf,
} from '../test/support/closing.ts'
import { ENS_BLOCK, labSignature, PAYEE, paymentRequest, USDC } from '../test/support/payments.ts'
import {
  CLOSED_POST_HOLD_SECONDS,
  type ClosingJobDeps,
  closingJob,
  FAILURE_BACKOFF_SECONDS,
  LEDGER_DISAGREEMENT_REPORT_SECONDS,
  MAX_CONSECUTIVE_FAILURES,
  repeatEvery,
} from './closing-job.ts'
import type { UsdcTransfer } from './grant-state.ts'
import { paymentDesk } from './payments.ts'
import type { GrantRecord } from './registry.ts'
import { ReservationStore } from './reservations.ts'
import type { SubmittedReturn } from './return-transfer.ts'
import { oneAtATimePerKey, type PerKeyTurn } from './serialized.ts'
import { MIN_CLOSING_STARTUP_DELAY_SECONDS } from './settings.ts'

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

type Landing = {
  outcome: SubmittedReturn['outcome']
  visibleAfter: number | null
  detail?: string
}

type PostLanding = { throws: boolean; visibleAfter: number | null }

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

type WorldOptions = {
  messages?: TopicMessage[]
  landings?: Landing[]
  transfers?: UsdcTransfer[]
  late?: Visible<UsdcTransfer>[]
  postLandings?: PostLanding[]
  start?: number
  balanceOffset?: bigint
}

function world(options: WorldOptions = {}) {
  let clock = options.start ?? START
  let counter = 0
  const transfers: Visible<UsdcTransfer>[] = [
    ...(options.transfers ?? funded).map((item) => ({ item, at: 0 })),
    ...(options.late ?? []),
  ]
  const feed: Visible<TopicMessage>[] = (options.messages ?? [requested, resultPosted(500)]).map(
    (item) => ({ item, at: 0 }),
  )
  const landings = [...(options.landings ?? [])]
  const postLandings = [...(options.postLandings ?? [])]
  const submitted: SubmittedReturn[] = []
  const posts: GrantClosed[] = []
  const logs: string[] = []
  let loads = 0
  let waitGate: Promise<void> | null = null

  const visible = <T>(entries: Visible<T>[]) =>
    entries.filter((entry) => entry.at <= clock).map((entry) => entry.item)
  const ledger = () => {
    const shown = visible(transfers)
    const balance = grantBalance(shown) + (options.balanceOffset ?? 0n)
    return derive({ transfers: shown, messages: visible(feed), now: clock }, balance)
  }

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
      const result = {
        transactionId,
        lapsesAt: clock + 136,
        outcome: landing.outcome,
        detail: landing.detail ?? 'SUCCESS',
      }
      submitted.push(result)
      if (landing.visibleAfter !== null) {
        const item = { ...returnOf(step.kind, step.credits, clock), transactionId }
        transfers.push({ item, at: clock + landing.visibleAfter })
      }
      return result
    },
    postClosed: async (message) => {
      posts.push(message)
      const landing = postLandings.shift() ?? { throws: false, visibleAfter: 1 }
      if (landing.visibleAfter !== null) {
        const at = clock + landing.visibleAfter
        feed.push({ item: posted(message, OPERATOR, at), at })
      }
      if (landing.throws) throw new Error('the receipt did not arrive')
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
    closedOnFeed: () =>
      visible(feed).filter((entry) => entry.message.type === 'grant.closed').length,
    holdWaits: (held: Promise<void> | null) => {
      waitGate = held
    },
  }
}

type World = ReturnType<typeof world>

const overfundedRunning = [contribution(DONOR_A, 15_000n, 200), contribution(DONOR_B, 10_000n, 300)]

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
    expect(steps).toEqual([{ action: 'transfer', kind: 'unspent', credits: threeDonorCredits }])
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

  it('backs off after a failed return, then tries again', async () => {
    const w = world({
      landings: [
        { outcome: 'failed', visibleAfter: null, detail: 'TOKEN_NOT_ASSOCIATED_TO_ACCOUNT' },
        { outcome: 'succeeded', visibleAfter: 0 },
      ],
    })
    const job = closingJob(w.deps())
    await job.tick()
    expect(w.logs).toContain(
      `${GRANT_ID}: unspent return ${w.submitted[0]?.transactionId} of 10000 failed: TOKEN_NOT_ASSOCIATED_TO_ACCOUNT`,
    )
    w.advance(FAILURE_BACKOFF_SECONDS[0] ?? 0)
    await job.tick()
    expect(w.submitted).toHaveLength(1)
    w.advance(1)
    await job.tick()
    expect(w.submitted.map((entry) => entry.outcome)).toEqual(['failed', 'succeeded'])
    expect(w.ledger().refunded).toBe(10_000n)
    expect(job.needsOperator(GRANT_ID)).toEqual([])
  })

  it('stops after three failed returns in a row and reports return_failing', async () => {
    const failing = {
      outcome: 'failed' as const,
      visibleAfter: null,
      detail: 'TOKEN_NOT_ASSOCIATED_TO_ACCOUNT',
    }
    const w = world({ landings: [failing, failing, failing] })
    const job = closingJob(w.deps())
    await job.tick()
    w.advance(61)
    await job.tick()
    w.advance(121)
    await job.tick()
    expect(w.submitted).toHaveLength(MAX_CONSECUTIVE_FAILURES)
    expect(job.needsOperator(GRANT_ID)).toEqual(['return_failing'])
    expect(w.logs).toContain(`${GRANT_ID} needs the operator: return_failing`)
    w.advance(100_000)
    await job.tick()
    await job.tick()
    expect(w.submitted).toHaveLength(MAX_CONSECUTIVE_FAILURES)
  })

  it('starts counting failures again after a return succeeds', async () => {
    const failing = { outcome: 'failed' as const, visibleAfter: null, detail: 'INVALID_SIGNATURE' }
    const w = world({
      transfers: overfundedRunning,
      messages: [requested],
      landings: [failing, failing, { outcome: 'succeeded', visibleAfter: 0 }],
    })
    const job = closingJob(w.deps())
    await job.tick()
    w.advance(61)
    await job.tick()
    w.advance(121)
    await job.tick()
    expect(w.submitted.map((entry) => entry.outcome)).toEqual(['failed', 'failed', 'succeeded'])
    expect(job.needsOperator(GRANT_ID)).toEqual([])
  })

  it('logs the cause of an unknown outcome', async () => {
    const w = world({ landings: [{ outcome: 'unknown', visibleAfter: null, detail: 'timed out' }] })
    await closingJob(w.deps()).tick()
    expect(w.logs).toContain(
      `${GRANT_ID}: unspent return ${w.submitted[0]?.transactionId} of 10000 unknown: timed out`,
    )
  })

  it('does not refund a grant as expired before the Mirror Node margin after fundBy', async () => {
    const w = world({
      start: FUND_BY + 1,
      transfers: [contribution(DONOR_A, 5_000n, 200)],
      late: [{ item: contribution(DONOR_B, 15_000n, FUND_BY - 1), at: FUND_BY + 4 }],
      messages: [requested],
    })
    const job = closingJob(w.deps())
    for (let second = 0; second < 20; second += 1) {
      await job.tick()
      w.advance(1)
    }
    w.advance(100)
    await job.tick()
    expect(w.submitted).toHaveLength(0)
    expect(w.ledger()).toMatchObject({ state: 'active', accepted: 20_000n, refunded: 0n })
  })

  it('posts grant.closed once when a post with an unknown outcome lands late', async () => {
    const w = world({ postLandings: [{ throws: true, visibleAfter: 60 }] })
    const job = closingJob(w.deps())
    await job.tick()
    await job.tick()
    expect(job.heldUntil(GRANT_ID)).not.toBeNull()
    for (const seconds of [10, 100, 30]) {
      w.advance(seconds)
      await job.tick()
    }
    expect(w.posts).toHaveLength(1)
    expect(w.closedOnFeed()).toBe(1)
    expect(w.ledger().state).toBe('closed')
  })

  it('posts grant.closed again only after the hold when an unknown post never lands', async () => {
    const w = world({ postLandings: [{ throws: true, visibleAfter: null }] })
    const job = closingJob(w.deps())
    await job.tick()
    await job.tick()
    w.advance(CLOSED_POST_HOLD_SECONDS - 10)
    await job.tick()
    expect(w.posts).toHaveLength(1)
    w.advance(11)
    await job.tick()
    await job.tick()
    expect(w.posts).toHaveLength(2)
    expect(w.closedOnFeed()).toBe(1)
  })

  it('holds a grant whose grant.closed the feed shows only after the wait', async () => {
    const w = world({ postLandings: [{ throws: false, visibleAfter: 30 }] })
    const job = closingJob(w.deps())
    await job.tick()
    await job.tick()
    expect(job.heldUntil(GRANT_ID)).not.toBeNull()
    w.advance(30)
    await job.tick()
    w.advance(CLOSED_POST_HOLD_SECONDS)
    await job.tick()
    expect(w.posts).toHaveLength(1)
    expect(w.closedOnFeed()).toBe(1)
  })

  it('after a restart sends once, after the delay, a transfer that never landed', async () => {
    const w = world({
      landings: [
        { outcome: 'unknown', visibleAfter: null },
        { outcome: 'succeeded', visibleAfter: 0 },
      ],
    })
    await closingJob(w.deps()).tick()
    w.advance(1)
    const restarted = closingJob(w.deps({ startupDelaySeconds: MIN_CLOSING_STARTUP_DELAY_SECONDS }))
    w.advance(10)
    await restarted.tick()
    expect(w.submitted).toHaveLength(1)
    w.advance(MIN_CLOSING_STARTUP_DELAY_SECONDS)
    await restarted.tick()
    await restarted.tick()
    await restarted.tick()
    expect(w.submitted).toHaveLength(2)
    expect(w.ledger().refunded).toBe(10_000n)
  })

  it('reports a grant whose transaction list and balance keep disagreeing, once', async () => {
    const w = world({ balanceOffset: 1n })
    const job = closingJob(w.deps())
    for (let run = 0; run < 3; run += 1) {
      await job.tick()
      w.advance(30)
    }
    await job.tick()
    await job.tick()
    expect(w.logs.filter((line) => line.includes('still disagree'))).toEqual([
      `${GRANT_ID}: the transaction list and the balance still disagree after ${LEDGER_DISAGREEMENT_REPORT_SECONDS} s`,
    ])
    expect(w.submitted).toHaveLength(0)
  })

  it('logs an error thrown outside the handling of one grant', async () => {
    const w = world()
    const job = closingJob({
      ...w.deps(),
      grants: () => {
        throw new Error('registry unreadable')
      },
    })
    await expect(job.tick()).resolves.toBeUndefined()
    expect(w.logs).toEqual(['closing run failed: registry unreadable'])
  })

  it('logs and goes on when reading the registry hangs', async () => {
    const w = world()
    const job = closingJob({
      ...w.deps(),
      grants: () => new Promise(() => undefined),
      registryTimeoutMs: 20,
    })
    const settled = await Promise.race([
      job.tick().then(() => 'settled'),
      new Promise((resolve) => setTimeout(() => resolve('hung'), 500)),
    ])
    expect(settled).toBe('settled')
    expect(w.logs).toEqual(['closing run failed: reading the registry took longer than 20 ms'])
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
      const stop = repeatEvery(
        async () => {
          running += 1
          most = Math.max(most, running)
          runs += 1
          if (runs === 1) await slow.opened
          running -= 1
        },
        1_000,
        () => undefined,
      )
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

  it('keeps going after a run that fails, and reports the failure', async () => {
    vi.useFakeTimers()
    try {
      let runs = 0
      const failures: string[] = []
      const stop = repeatEvery(
        async () => {
          runs += 1
          throw new Error('boom')
        },
        1_000,
        (line) => failures.push(line),
      )
      await vi.advanceTimersByTimeAsync(3_000)
      stop()
      expect(runs).toBe(3)
      expect(failures).toEqual([
        'repeated run failed: boom',
        'repeated run failed: boom',
        'repeated run failed: boom',
      ])
    } finally {
      vi.useRealTimers()
    }
  })
})
