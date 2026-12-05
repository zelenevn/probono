import { type GrantClosed, validateMessage } from '@probono/shared'
import { describe, expect, it } from 'vitest'
import {
  BUDGET,
  contribution,
  DONOR_A,
  DONOR_B,
  DONOR_C,
  derive,
  FEE_PAYER,
  GRANT,
  GRANT_ID,
  grantRequest,
  irregularCredit,
  irregularTotal,
  LAB,
  OPERATOR,
  payment,
  posted,
  requested,
  resultPosted,
  returned,
  returnedTotal,
  runToEnd,
  type Scenario,
  SPEND_BY,
} from '../test/support/closing.ts'
import {
  type ClosingStatus,
  type ClosingStep,
  MAX_RETURN_RECIPIENTS,
  type NeedsOperatorReason,
  planClosing,
} from './closing.ts'
import type { UsdcTransfer } from './grant-state.ts'
import { MIRROR_CATCH_UP_SECONDS } from './reservations.ts'

const RUNNING = 1_500
const AFTER_FUND_BY = 1_100

function closedMessage(spent: bigint, refunds: [string, bigint, string][]): GrantClosed {
  return {
    v: 1,
    type: 'grant.closed',
    grantId: GRANT_ID,
    spent: spent.toString(),
    refunds: refunds.map(([to, amount, txId]) => ({ to, amount: amount.toString(), txId })),
  }
}

function transfer(
  kind: 'excess' | 'expired' | 'unspent',
  credits: [string, bigint][],
): ClosingStep {
  return {
    action: 'transfer',
    kind,
    credits: credits.map(([account, amount]) => ({ account, amount })),
  }
}

function donors(count: number, first = 810): string[] {
  return Array.from({ length: count }, (_, index) => `0.0.${first + index}`)
}

const none: ClosingStep = { action: 'none' }

const openReservation = {
  grantId: GRANT_ID,
  transactionId: `${FEE_PAYER}-560-000000000`,
  amount: 10_000n,
  lapsesAt: 695,
}

const fullySpent = [
  contribution(DONOR_A, BUDGET, 200),
  payment(10_000n, 300),
  payment(10_000n, 400),
]
const threeDonorsHalfSpent = [
  contribution(DONOR_A, 7_001n, 200),
  contribution(DONOR_B, 6_999n, 210),
  contribution(DONOR_C, 6_000n, 220),
  payment(10_000n, 300),
]
const threeDonorRefund = returned(
  'unspent',
  [
    [DONOR_A, 3_501n],
    [DONOR_B, 3_499n],
    [DONOR_C, 3_000n],
  ],
  700,
)
const overfunded = [contribution(DONOR_A, 15_000n, 200), contribution(DONOR_B, 10_000n, 300)]
const smallBudget = posted(
  grantRequest({
    budget: '11000',
    plan: [{ provider: 'node-1.providers.probono.eth', model: 'm', calls: 1, unitPrice: '11000' }],
  }),
  LAB,
  100,
)

type Case = {
  name: string
  scenario: Scenario
  step: ClosingStep
  status: ClosingStatus
  needsOperator?: NeedsOperatorReason[]
  owed: bigint[]
}

const cases: Case[] = [
  {
    name: 'a grant spent in full posts grant.closed with nothing to refund',
    scenario: {
      transfers: fullySpent,
      messages: [requested, resultPosted(500)],
      reservations: [],
      now: 600,
    },
    step: { action: 'post_closed', message: closedMessage(BUDGET, []) },
    status: 'posting_closed',
    owed: [0n],
  },
  {
    name: 'a partly spent grant with three donors refunds by share, the remainder to the first',
    scenario: {
      transfers: threeDonorsHalfSpent,
      messages: [requested, resultPosted(500)],
      reservations: [],
      now: 600,
    },
    step: transfer('unspent', [
      [DONOR_A, 3_501n],
      [DONOR_B, 3_499n],
      [DONOR_C, 3_000n],
    ]),
    status: 'refunding',
    owed: [3_501n, 3_499n, 3_000n],
  },
  {
    name: 'a grant past spendBy without a result refunds the unspent part',
    scenario: {
      transfers: [
        contribution(DONOR_A, 15_000n, 200),
        contribution(DONOR_B, 5_000n, 300),
        payment(1n, 400),
      ],
      messages: [requested],
      reservations: [],
      now: SPEND_BY + 1,
    },
    step: transfer('unspent', [
      [DONOR_A, 15_000n],
      [DONOR_B, 4_999n],
    ]),
    status: 'refunding',
    owed: [15_000n, 4_999n],
  },
  {
    name: 'excess is returned while the grant is still active',
    scenario: { transfers: overfunded, messages: [requested], reservations: [], now: RUNNING },
    step: transfer('excess', [[DONOR_B, 5_000n]]),
    status: 'returning_excess',
    owed: [0n, 5_000n],
  },
  {
    name: 'the remainder goes to the first donor even when a later donor gave more',
    scenario: {
      transfers: [
        contribution(DONOR_A, 1_000n, 200),
        contribution(DONOR_B, 5_000n, 210),
        contribution(DONOR_C, 5_000n, 220),
        payment(999n, 300),
      ],
      messages: [smallBudget, resultPosted(500)],
      reservations: [],
      now: 600,
    },
    step: transfer('unspent', [
      [DONOR_A, 911n],
      [DONOR_B, 4_545n],
      [DONOR_C, 4_545n],
    ]),
    status: 'refunding',
    owed: [911n, 4_545n, 4_545n],
  },
  {
    name: 'a donor owed excess and a refund gets one credit for the sum',
    scenario: {
      transfers: [...overfunded, payment(10_000n, 400)],
      messages: [requested, resultPosted(500)],
      reservations: [],
      now: 600,
    },
    step: transfer('unspent', [
      [DONOR_A, 7_500n],
      [DONOR_B, 7_500n],
    ]),
    status: 'refunding',
    owed: [7_500n, 7_500n],
  },
  {
    name: 'an expired grant returns every contribution of its two donors in full',
    scenario: {
      transfers: [
        contribution(DONOR_A, 6_000n, 200),
        contribution(DONOR_B, 4_000n, 300),
        contribution(DONOR_B, 1_000n, 1_050),
      ],
      messages: [requested],
      reservations: [],
      now: AFTER_FUND_BY,
    },
    step: transfer('expired', [
      [DONOR_A, 6_000n],
      [DONOR_B, 5_000n],
    ]),
    status: 'refunding',
    owed: [6_000n, 4_000n, 1_000n],
  },
  {
    name: 'an expired grant whose contributions are back posts grant.closed with zero spent',
    scenario: {
      transfers: [
        contribution(DONOR_A, 6_000n, 200),
        contribution(DONOR_B, 4_000n, 300),
        returned(
          'expired',
          [
            [DONOR_A, 6_000n],
            [DONOR_B, 4_000n],
          ],
          1_050,
        ),
      ],
      messages: [requested],
      reservations: [],
      now: AFTER_FUND_BY,
    },
    step: {
      action: 'post_closed',
      message: closedMessage(0n, [
        [DONOR_A, 6_000n, `${OPERATOR}-1050-000000000`],
        [DONOR_B, 4_000n, `${OPERATOR}-1050-000000000`],
      ]),
    },
    status: 'posting_closed',
    owed: [0n, 0n],
  },
  {
    name: 'a result posted while a reservation is open waits for it to lapse',
    scenario: {
      transfers: [contribution(DONOR_A, BUDGET, 200)],
      messages: [requested, resultPosted(500)],
      reservations: [openReservation],
      now: 600,
    },
    step: none,
    status: 'waiting_for_reservations',
    owed: [0n],
  },
  {
    name: 'excess is still returned while a reservation holds the refund back',
    scenario: {
      transfers: overfunded,
      messages: [requested, resultPosted(500)],
      reservations: [openReservation],
      now: 600,
    },
    step: transfer('excess', [[DONOR_B, 5_000n]]),
    status: 'returning_excess',
    owed: [0n, 5_000n],
  },
  {
    name: 'a refund the ledger already shows is not made again',
    scenario: {
      transfers: [...threeDonorsHalfSpent, threeDonorRefund],
      messages: [requested, resultPosted(500)],
      reservations: [],
      now: 800,
    },
    step: {
      action: 'post_closed',
      message: closedMessage(10_000n, [
        [DONOR_A, 3_501n, `${OPERATOR}-700-000000000`],
        [DONOR_B, 3_499n, `${OPERATOR}-700-000000000`],
        [DONOR_C, 3_000n, `${OPERATOR}-700-000000000`],
      ]),
    },
    status: 'posting_closed',
    owed: [0n, 0n, 0n],
  },
  {
    name: 'excess the ledger already shows returned is not returned again',
    scenario: {
      transfers: [...overfunded, returned('excess', [[DONOR_B, 5_000n]], 400)],
      messages: [requested],
      reservations: [],
      now: RUNNING,
    },
    step: none,
    status: 'running',
    owed: [0n, 0n],
  },
  {
    name: 'an irregular credit is left and reported, the donors are still refunded',
    scenario: {
      transfers: [contribution(DONOR_A, BUDGET, 200), irregularCredit(3_000n, 300)],
      messages: [requested, resultPosted(500)],
      reservations: [],
      now: 600,
    },
    step: transfer('unspent', [[DONOR_A, BUDGET]]),
    status: 'refunding',
    needsOperator: ['irregular_credit'],
    owed: [BUDGET],
  },
  {
    name: 'a grant.closed that already exists ends the closing',
    scenario: {
      transfers: fullySpent,
      messages: [requested, resultPosted(500), posted(closedMessage(BUDGET, []), OPERATOR, 600)],
      reservations: [],
      now: 700,
    },
    step: none,
    status: 'closed',
    owed: [0n],
  },
]

describe('planClosing', () => {
  it.each(cases)('$name', ({ scenario, step, status, needsOperator = [], owed }) => {
    const plan = planClosing(derive(scenario), scenario.reservations, scenario.now)
    expect(plan.step).toEqual(step)
    expect(plan.status).toBe(status)
    expect(plan.needsOperator).toEqual(needsOperator)
    expect(plan.owed.map((entry) => entry.amount)).toEqual(owed)
  })

  it.each(cases)('$name; in the end returned plus spent equals received', ({ scenario }) => {
    const end = runToEnd(scenario)
    expect(returnedTotal(end) + end.spent + irregularTotal(end)).toBe(end.received)
    expect(end.balance).toBe(irregularTotal(end))
    expect(end.closedPosted).toBe(true)
  })

  it('sends one credit per donor however many contributions the donor made', () => {
    const ledger = derive({
      transfers: [
        contribution(DONOR_A, 5_000n, 200),
        contribution(DONOR_B, 5_000n, 210),
        contribution(DONOR_A, 10_000n, 220),
      ],
      messages: [requested, resultPosted(500)],
      now: 600,
    })
    expect(planClosing(ledger, [], 600).step).toEqual(
      transfer('unspent', [
        [DONOR_A, 15_000n],
        [DONOR_B, 5_000n],
      ]),
    )
  })

  it('names each owed amount by its contribution and contributor', () => {
    const ledger = derive({ transfers: overfunded, messages: [requested], now: RUNNING })
    expect(planClosing(ledger, [], RUNNING).owed).toEqual([
      { transactionId: `${DONOR_A}-200-000000000`, contributor: DONOR_A, amount: 0n },
      { transactionId: `${DONOR_B}-300-000000000`, contributor: DONOR_B, amount: 5_000n },
    ])
  })

  it('reports a grant without terms as not started', () => {
    expect(planClosing(derive({ transfers: [], messages: [], now: 600 }), [], 600)).toEqual({
      step: none,
      status: 'not_started',
      needsOperator: [],
      owed: [],
    })
  })

  it('reports a credit before the terms as needing the operator and moves nothing', () => {
    const early = contribution(DONOR_A, 5_000n, 50)
    const plan = planClosing(
      derive({ transfers: [early], messages: [requested], now: AFTER_FUND_BY }),
      [],
      AFTER_FUND_BY,
    )
    expect(plan).toEqual({
      step: none,
      status: 'nothing_to_return',
      needsOperator: ['irregular_credit'],
      owed: [],
    })
  })

  it('does not post grant.closed for an expired grant that never received anything', () => {
    const plan = planClosing(
      derive({ transfers: [], messages: [requested], now: AFTER_FUND_BY }),
      [],
      AFTER_FUND_BY,
    )
    expect(plan).toEqual({ step: none, status: 'nothing_to_return', needsOperator: [], owed: [] })
  })

  it('waits while the transfer list and the balance disagree', () => {
    const ledger = derive({ transfers: overfunded, messages: [requested], now: RUNNING }, 20_000n)
    expect(planClosing(ledger, [], RUNNING)).toMatchObject({
      step: none,
      status: 'waiting_for_ledger',
    })
  })

  it('stops at a debit nobody expected', () => {
    const theft: UsdcTransfer = {
      ...payment(1_000n, 400),
      transactionId: `${DONOR_C}-400-000000000`,
    }
    const ledger = derive({ transfers: [...overfunded, theft], messages: [requested], now: 600 })
    expect(planClosing(ledger, [], 600)).toMatchObject({
      step: none,
      status: 'stopped',
      needsOperator: ['unexpected_debit'],
    })
  })

  it('stops at an operator debit whose memo it cannot read', () => {
    const unlabelled = { ...returned('excess', [[DONOR_B, 5_000n]], 400), memo: 'refund' }
    const ledger = derive({
      transfers: [...overfunded, unlabelled],
      messages: [requested],
      now: RUNNING,
    })
    expect(planClosing(ledger, [], RUNNING)).toMatchObject({
      step: none,
      status: 'stopped',
      needsOperator: ['unrecognised_return'],
    })
  })

  it('stops at a return labelled for another grant', () => {
    const elsewhere = returned('excess', [[DONOR_B, 5_000n]], 400, 'grant-close-02')
    const ledger = derive({
      transfers: [...overfunded, elsewhere],
      messages: [requested],
      now: RUNNING,
    })
    expect(planClosing(ledger, [], RUNNING)).toMatchObject({
      step: none,
      status: 'stopped',
      needsOperator: ['unrecognised_return'],
    })
  })

  it('stops when a step would need more credits than one transfer allows', () => {
    const transfers = donors(MAX_RETURN_RECIPIENTS + 1).map((donor, index) =>
      contribution(donor, 2_000n, 200 + index),
    )
    const ledger = derive({ transfers, messages: [requested, resultPosted(500)], now: 600 })
    expect(planClosing(ledger, [], 600)).toMatchObject({
      step: none,
      status: 'stopped',
      needsOperator: ['too_many_recipients'],
    })
  })

  it('refunds the largest number of recipients one transfer allows', () => {
    const transfers = donors(MAX_RETURN_RECIPIENTS).map((donor, index) =>
      contribution(donor, index === 0 ? 4_000n : 2_000n, 200 + index),
    )
    const ledger = derive({ transfers, messages: [requested, resultPosted(500)], now: 600 })
    const { step } = planClosing(ledger, [], 600)
    expect(step.action === 'transfer' && step.credits.length).toBe(MAX_RETURN_RECIPIENTS)
  })

  it('stops when grant.closed would exceed the message size limit', () => {
    const many = donors(MAX_RETURN_RECIPIENTS, 1_000_810)
    const firstWave = many.map((donor, index) => contribution(donor, 30_000n, 200 + index))
    const secondWave = many.map((donor, index) => contribution(donor, 30_000n, 300 + index))
    const firstExcess = many.map((donor, index): [string, bigint] => [
      donor,
      index === 0 ? 10_000n : 30_000n,
    ])
    const secondExcess = many.map((donor): [string, bigint] => [donor, 30_000n])
    const ledger = derive({
      transfers: [
        ...firstWave,
        ...secondWave,
        returned('excess', firstExcess, 250),
        returned('excess', secondExcess, 350),
        returned('unspent', [[many[0] ?? '', BUDGET]], 700),
      ],
      messages: [requested, resultPosted(500)],
      now: 800,
    })
    expect(planClosing(ledger, [], 800)).toMatchObject({
      step: none,
      status: 'stopped',
      needsOperator: ['closed_message_too_large'],
    })
  })

  it('builds a grant.closed that the shared schema accepts', () => {
    const ledger = derive({
      transfers: [...threeDonorsHalfSpent, threeDonorRefund],
      messages: [requested, resultPosted(500)],
      now: 800,
    })
    const { step } = planClosing(ledger, [], 800)
    expect(step.action === 'post_closed' && validateMessage(step.message)).toMatchObject({
      ok: true,
    })
  })

  it('never credits the grant account itself', () => {
    const ledger = derive({ transfers: overfunded, messages: [requested], now: RUNNING })
    const { step } = planClosing(ledger, [], RUNNING)
    expect(step.action === 'transfer' && step.credits.map((c) => c.account)).not.toContain(GRANT)
  })

  describe('the moment a reservation lapses', () => {
    const scenario = (now: number, transfers = [contribution(DONOR_A, BUDGET, 200)]) =>
      planClosing(
        derive({ transfers, messages: [requested, resultPosted(500)], now }),
        [openReservation],
        now,
      )

    it('still waits in the second the reservation lapses', () => {
      expect(scenario(openReservation.lapsesAt)).toMatchObject({
        step: none,
        status: 'waiting_for_reservations',
      })
    })

    it('refunds one second later', () => {
      expect(scenario(openReservation.lapsesAt + 1).step).toEqual(
        transfer('unspent', [[DONOR_A, BUDGET]]),
      )
    })

    it('does not wait for a reservation whose payment is already on the ledger', () => {
      const settled = [contribution(DONOR_A, BUDGET, 200), payment(10_000n, 560)]
      expect(scenario(600, settled).step).toEqual(transfer('unspent', [[DONOR_A, 10_000n]]))
    })
  })

  describe('the moment an underfunded grant counts as expired for refunding', () => {
    const underfunded = [contribution(DONOR_A, 6_000n, 200), contribution(DONOR_B, 4_000n, 300)]
    const margin = 1_000 + MIRROR_CATCH_UP_SECONDS

    it('waits for the Mirror Node margin after fundBy', () => {
      const ledger = derive({ transfers: underfunded, messages: [requested], now: margin })
      expect(ledger.state).toBe('expired')
      expect(planClosing(ledger, [], margin)).toMatchObject({
        step: none,
        status: 'waiting_for_ledger',
      })
    })

    it('refunds every contribution once the margin has passed', () => {
      const ledger = derive({ transfers: underfunded, messages: [requested], now: margin + 1 })
      expect(planClosing(ledger, [], margin + 1).step).toEqual(
        transfer('expired', [
          [DONOR_A, 6_000n],
          [DONOR_B, 4_000n],
        ]),
      )
    })
  })
})
