import type { GrantRequest, Message, TopicMessage } from '@probono/shared'
import { describe, expect, it } from 'vitest'
import {
  deriveGrantState,
  type GrantLedger,
  type GrantStateInput,
  type UsdcTransfer,
  usdcTransfers,
} from './grant-state.ts'

const GRANT = '0.0.500'
const LAB = '0.0.600'
const OPERATOR = '0.0.700'
const FEE_PAYER = '0.0.7162784'
const DONOR_A = '0.0.801'
const DONOR_B = '0.0.802'
const PROVIDER = '0.0.900'
const STRANGER = '0.0.999'
const USDC = '0.0.429274'
const GRANT_ID = 'grant-test-01'
const FUND_BY = 1_000
const SPEND_BY = 2_000

function request(overrides: Partial<GrantRequest> = {}): GrantRequest {
  return {
    v: 1,
    type: 'grant.request',
    grantId: GRANT_ID,
    lab: 'lab-a.probono.eth',
    title: 'Test grant',
    specUri: 'https://example.org/spec.md',
    specHash: 'a'.repeat(64),
    plan: [{ provider: 'node-1.probono.eth', model: 'm', calls: 2, unitPrice: '10000' }],
    budget: '20000',
    fundBy: FUND_BY,
    spendBy: SPEND_BY,
    account: GRANT,
    ...overrides,
  }
}

let sequence = 0
function posted(message: Message, payer: string, seconds: number): TopicMessage {
  sequence += 1
  return { sequenceNumber: sequence, consensusTimestamp: `${seconds}.000000000`, payer, message }
}

const theRequest = () => posted(request(), LAB, 100)
const closed = (payer = OPERATOR) =>
  posted({ v: 1, type: 'grant.closed', grantId: GRANT_ID, spent: '0', refunds: [] }, payer, 1_500)
const result = (payer = LAB) =>
  posted(
    {
      v: 1,
      type: 'grant.result',
      grantId: GRANT_ID,
      resultUri: 'https://x.org/r',
      resultHash: 'b'.repeat(64),
    },
    payer,
    1_400,
  )
const funding = (donor: string, amount: string) =>
  posted(
    {
      v: 1,
      type: 'grant.funding',
      grantId: GRANT_ID,
      donor: 'donor.probono.eth',
      amount,
      txId: `${donor}-200-000000000`,
      checks: { labName: true, accountKey: true, providers: true, budget: true, mandate: true },
    },
    donor,
    210,
  )

function txId(payer: string, seconds: number) {
  return `${payer}-${seconds}-000000000`
}

function credit(from: string, amount: bigint, seconds: number, nanos = '000000001'): UsdcTransfer {
  return {
    transactionId: txId(from, seconds),
    consensusTimestamp: `${seconds}.${nanos}`,
    movements: [
      { account: from, amount: -amount },
      { account: GRANT, amount },
    ],
  }
}

function debit(payer: string, to: string, amount: bigint, seconds: number): UsdcTransfer {
  return {
    transactionId: txId(payer, seconds),
    consensusTimestamp: `${seconds}.000000001`,
    movements: [
      { account: GRANT, amount: -amount },
      { account: to, amount },
    ],
  }
}

function derive(overrides: Partial<Omit<GrantStateInput, 'grant' | 'parties'>> = {}): GrantLedger {
  return deriveGrantState({
    grant: { grantId: GRANT_ID, accountId: GRANT, labAccountId: LAB },
    parties: { operatorAccountId: OPERATOR, facilitatorFeePayer: FEE_PAYER },
    transfers: [],
    messages: [theRequest()],
    balance: 0n,
    now: 500,
    ...overrides,
  })
}

function reversed<T>(items: T[]): T[] {
  return [...items].reverse()
}

function rotatedReversed<T>(items: T[]): T[] {
  const [first, ...rest] = reversed(items)
  return first === undefined ? [] : [...rest, first]
}

type Case = {
  name: string
  input: Partial<Omit<GrantStateInput, 'grant' | 'parties'>>
  expected: Partial<{
    state: GrantLedger['state']
    spendingAllowed: boolean
    accepted: bigint
    excess: bigint
    spent: bigint
    refunded: bigint
    unexpected: bigint
    received: bigint
    checkHolds: boolean
    conserving: boolean
    contributions: Array<Partial<GrantLedger['contributions'][number]>>
    irregular: Array<Partial<GrantLedger['irregular'][number]>>
    payments: Array<Partial<GrantLedger['payments'][number]>>
    refunds: Array<Partial<GrantLedger['refunds'][number]>>
    unexpectedDebits: Array<Partial<GrantLedger['unexpectedDebits'][number]>>
  }>
}

const cases: Case[] = [
  {
    name: 'funded exactly',
    input: { transfers: [credit(DONOR_A, 20_000n, 200)], balance: 20_000n },
    expected: {
      state: 'active',
      spendingAllowed: true,
      accepted: 20_000n,
      excess: 0n,
      received: 20_000n,
      checkHolds: true,
      conserving: true,
      contributions: [
        {
          contributor: DONOR_A,
          amount: 20_000n,
          accepted: 20_000n,
          excess: 0n,
          transactionId: txId(DONOR_A, 200),
          consensusTimestamp: '200.000000001',
        },
      ],
    },
  },
  {
    name: 'underfunded before the deadline',
    input: { transfers: [credit(DONOR_A, 15_000n, 200)], balance: 15_000n, now: 900 },
    expected: {
      state: 'open',
      spendingAllowed: false,
      accepted: 15_000n,
      excess: 0n,
      checkHolds: true,
    },
  },
  {
    name: 'underfunded at the deadline',
    input: { transfers: [credit(DONOR_A, 15_000n, 200)], balance: 15_000n, now: FUND_BY + 1 },
    expected: {
      state: 'expired',
      spendingAllowed: false,
      accepted: 15_000n,
      excess: 0n,
      checkHolds: true,
      contributions: [{ contributor: DONOR_A, accepted: 15_000n, excess: 0n }],
    },
  },
  {
    name: 'exactly at fundBy the grant is still open',
    input: { transfers: [credit(DONOR_A, 15_000n, 200)], balance: 15_000n, now: FUND_BY },
    expected: { state: 'open' },
  },
  {
    name: 'one transfer that overshoots',
    input: { transfers: [credit(DONOR_A, 25_000n, 200)], balance: 25_000n },
    expected: {
      state: 'active',
      accepted: 20_000n,
      excess: 5_000n,
      checkHolds: true,
      contributions: [{ contributor: DONOR_A, amount: 25_000n, accepted: 20_000n, excess: 5_000n }],
    },
  },
  {
    name: 'two donors where the later one is partly excess',
    input: {
      transfers: [credit(DONOR_A, 10_000n, 200), credit(DONOR_B, 15_000n, 300)],
      balance: 25_000n,
    },
    expected: {
      state: 'active',
      accepted: 20_000n,
      excess: 5_000n,
      received: 25_000n,
      checkHolds: true,
      contributions: [
        { contributor: DONOR_A, amount: 10_000n, accepted: 10_000n, excess: 0n },
        { contributor: DONOR_B, amount: 15_000n, accepted: 10_000n, excess: 5_000n },
      ],
    },
  },
  {
    name: 'contributions are ordered by consensus time, not by input order',
    input: {
      transfers: [credit(DONOR_B, 15_000n, 300), credit(DONOR_A, 10_000n, 200)],
      balance: 25_000n,
    },
    expected: {
      contributions: [
        { contributor: DONOR_A, accepted: 10_000n, excess: 0n },
        { contributor: DONOR_B, accepted: 10_000n, excess: 5_000n },
      ],
    },
  },
  {
    name: 'a contribution after activation',
    input: {
      transfers: [credit(DONOR_A, 20_000n, 200), credit(DONOR_B, 5_000n, 300)],
      balance: 25_000n,
    },
    expected: {
      state: 'active',
      accepted: 20_000n,
      excess: 5_000n,
      contributions: [
        { contributor: DONOR_A, accepted: 20_000n, excess: 0n },
        { contributor: DONOR_B, amount: 5_000n, accepted: 0n, excess: 5_000n },
      ],
    },
  },
  {
    name: 'a contribution after fundBy',
    input: {
      transfers: [credit(DONOR_A, 10_000n, 200), credit(DONOR_B, 10_000n, FUND_BY, '000000001')],
      balance: 20_000n,
      now: FUND_BY + 100,
    },
    expected: {
      state: 'expired',
      spendingAllowed: false,
      accepted: 10_000n,
      excess: 10_000n,
      checkHolds: true,
      contributions: [
        { contributor: DONOR_A, accepted: 10_000n, excess: 0n },
        {
          contributor: DONOR_B,
          accepted: 0n,
          excess: 10_000n,
          consensusTimestamp: '1000.000000001',
        },
      ],
    },
  },
  {
    name: 'a contribution exactly at fundBy still counts and activates',
    input: {
      transfers: [credit(DONOR_A, 10_000n, 200), credit(DONOR_B, 10_000n, FUND_BY, '000000000')],
      balance: 20_000n,
      now: FUND_BY + 100,
    },
    expected: { state: 'active', accepted: 20_000n, excess: 0n },
  },
  {
    name: 'an irregular credit that debits several accounts',
    input: {
      transfers: [
        {
          transactionId: txId(DONOR_A, 200),
          consensusTimestamp: '200.000000001',
          movements: [
            { account: DONOR_A, amount: -6_000n },
            { account: DONOR_B, amount: -4_000n },
            { account: GRANT, amount: 10_000n },
          ],
        },
      ],
      balance: 10_000n,
    },
    expected: {
      state: 'open',
      accepted: 0n,
      excess: 10_000n,
      received: 10_000n,
      checkHolds: true,
      contributions: [],
      irregular: [
        {
          transactionId: txId(DONOR_A, 200),
          amount: 10_000n,
          debited: [DONOR_A, DONOR_B],
          reason: 'not_one_debit',
        },
      ],
    },
  },
  {
    name: 'an irregular credit that arrives before the grant has terms',
    input: {
      transfers: [credit(DONOR_A, 20_000n, 50), credit(DONOR_B, 20_000n, 200)],
      balance: 40_000n,
    },
    expected: {
      state: 'active',
      accepted: 20_000n,
      excess: 20_000n,
      contributions: [{ contributor: DONOR_B, accepted: 20_000n, excess: 0n }],
      irregular: [{ transactionId: txId(DONOR_A, 50), amount: 20_000n, reason: 'before_terms' }],
    },
  },
  {
    name: 'a payment through the facilitator',
    input: {
      transfers: [credit(DONOR_A, 20_000n, 200), debit(FEE_PAYER, PROVIDER, 3_000n, 400)],
      balance: 17_000n,
    },
    expected: {
      state: 'active',
      spendingAllowed: true,
      spent: 3_000n,
      refunded: 0n,
      unexpected: 0n,
      checkHolds: true,
      conserving: true,
      payments: [
        {
          transactionId: txId(FEE_PAYER, 400),
          amount: 3_000n,
          payer: FEE_PAYER,
          credited: [PROVIDER],
        },
      ],
    },
  },
  {
    name: 'a refund by the operator',
    input: {
      transfers: [credit(DONOR_A, 15_000n, 200), debit(OPERATOR, DONOR_A, 15_000n, 1_100)],
      balance: 0n,
      now: 1_200,
    },
    expected: {
      state: 'expired',
      spent: 0n,
      refunded: 15_000n,
      checkHolds: true,
      conserving: true,
      refunds: [{ transactionId: txId(OPERATOR, 1_100), amount: 15_000n, credited: [DONOR_A] }],
    },
  },
  {
    name: 'an unexpected debit',
    input: {
      transfers: [credit(DONOR_A, 20_000n, 200), debit(STRANGER, STRANGER, 2_000n, 400)],
      balance: 18_000n,
    },
    expected: {
      state: 'active',
      spendingAllowed: false,
      spent: 0n,
      refunded: 0n,
      unexpected: 2_000n,
      checkHolds: true,
      conserving: false,
      unexpectedDebits: [{ transactionId: txId(STRANGER, 400), amount: 2_000n, payer: STRANGER }],
    },
  },
  {
    name: 'a balance the ledger does not explain, which does not stop spending',
    input: { transfers: [credit(DONOR_A, 20_000n, 200)], balance: 19_000n },
    expected: { state: 'active', spendingAllowed: true, checkHolds: false, conserving: false },
  },
  {
    name: 'a second grant.request with other terms',
    input: {
      messages: [theRequest(), posted(request({ budget: '50000', fundBy: 5_000 }), LAB, 150)],
      transfers: [credit(DONOR_A, 25_000n, 200)],
      balance: 25_000n,
    },
    expected: { state: 'active', accepted: 20_000n, excess: 5_000n },
  },
  {
    name: 'a grant.request from the wrong account',
    input: {
      messages: [posted(request(), STRANGER, 100)],
      transfers: [credit(DONOR_A, 20_000n, 200)],
      balance: 20_000n,
    },
    expected: {
      state: 'awaiting_request',
      spendingAllowed: false,
      accepted: 0n,
      excess: 20_000n,
      checkHolds: true,
      irregular: [{ amount: 20_000n, reason: 'before_terms' }],
    },
  },
  {
    name: 'a grant.request from the wrong account before the right one',
    input: {
      messages: [posted(request({ budget: '1' }), STRANGER, 90), theRequest()],
      transfers: [credit(DONOR_A, 20_000n, 200)],
      balance: 20_000n,
    },
    expected: { state: 'active', accepted: 20_000n, excess: 0n },
  },
  {
    name: 'grant.request messages for another grant ID or another account',
    input: {
      messages: [
        posted(request({ grantId: 'other-grant' }), LAB, 90),
        posted(request({ account: '0.0.501' }), LAB, 95),
      ],
    },
    expected: { state: 'awaiting_request' },
  },
  {
    name: 'duplicate grant.funding messages, which change nothing',
    input: {
      messages: [theRequest(), funding(DONOR_A, '20000'), funding(DONOR_A, '20000')],
      transfers: [credit(DONOR_A, 10_000n, 200)],
      balance: 10_000n,
    },
    expected: {
      state: 'open',
      accepted: 10_000n,
      excess: 0n,
      contributions: [{ contributor: DONOR_A, accepted: 10_000n }],
    },
  },
  {
    name: 'a transaction listed twice is counted once',
    input: {
      transfers: [credit(DONOR_A, 10_000n, 200), credit(DONOR_A, 10_000n, 200)],
      balance: 10_000n,
    },
    expected: { state: 'open', accepted: 10_000n, received: 10_000n, checkHolds: true },
  },
  {
    name: 'grant.closed from the operator closes an active grant',
    input: {
      messages: [theRequest(), closed()],
      transfers: [credit(DONOR_A, 20_000n, 200)],
      balance: 20_000n,
    },
    expected: { state: 'closed', spendingAllowed: false },
  },
  {
    name: 'grant.closed from anyone else is ignored',
    input: {
      messages: [theRequest(), closed(STRANGER)],
      transfers: [credit(DONOR_A, 20_000n, 200)],
      balance: 20_000n,
    },
    expected: { state: 'active', spendingAllowed: true },
  },
  {
    name: 'grant.closed on a grant that was never activated leaves it expired',
    input: {
      messages: [theRequest(), closed()],
      transfers: [credit(DONOR_A, 5_000n, 200)],
      balance: 5_000n,
      now: 1_600,
    },
    expected: { state: 'expired' },
  },
  {
    name: 'grant.result from the lab stops spending',
    input: {
      messages: [theRequest(), result()],
      transfers: [credit(DONOR_A, 20_000n, 200)],
      balance: 20_000n,
    },
    expected: { state: 'active', spendingAllowed: false },
  },
  {
    name: 'grant.result from anyone else does not stop spending',
    input: {
      messages: [theRequest(), result(STRANGER)],
      transfers: [credit(DONOR_A, 20_000n, 200)],
      balance: 20_000n,
    },
    expected: { state: 'active', spendingAllowed: true },
  },
  {
    name: 'spending stops once spendBy has passed',
    input: { transfers: [credit(DONOR_A, 20_000n, 200)], balance: 20_000n, now: SPEND_BY + 1 },
    expected: { state: 'active', spendingAllowed: false },
  },
  {
    name: 'spending is still allowed at spendBy',
    input: { transfers: [credit(DONOR_A, 20_000n, 200)], balance: 20_000n, now: SPEND_BY },
    expected: { state: 'active', spendingAllowed: true },
  },
]

describe('deriveGrantState', () => {
  it.each(cases)('$name', ({ input, expected }) => {
    const ledger = derive(input)
    const { contributions, irregular, payments, refunds, unexpectedDebits, ...scalars } = expected
    expect(ledger).toMatchObject(scalars)
    if (contributions) {
      expect(ledger.contributions).toHaveLength(contributions.length)
      contributions.forEach((entry, index) => {
        expect(ledger.contributions[index]).toMatchObject(entry)
      })
    }
    for (const [list, entries] of [
      [ledger.irregular, irregular],
      [ledger.payments, payments],
      [ledger.refunds, refunds],
      [ledger.unexpectedDebits, unexpectedDebits],
    ] as const) {
      if (!entries) continue
      expect(list).toHaveLength(entries.length)
      entries.forEach((entry, index) => {
        expect(list[index]).toMatchObject(entry)
      })
    }
  })

  it.each(cases)('$name gives the same result for shuffled input', ({ input }) => {
    const messages = input.messages ?? [theRequest()]
    const transfers = input.transfers ?? []
    const sorted = derive({ ...input, messages, transfers })
    for (const shuffle of [reversed, rotatedReversed]) {
      expect(
        derive({ ...input, messages: shuffle(messages), transfers: shuffle(transfers) }),
      ).toEqual(sorted)
    }
  })

  it('reports the terms of the first valid request', () => {
    const ledger = derive({
      messages: [theRequest(), posted(request({ budget: '50000' }), LAB, 150)],
    })
    expect(ledger.terms).toMatchObject({
      budget: 20_000n,
      fundBy: FUND_BY,
      spendBy: SPEND_BY,
      consensusTimestamp: '100.000000000',
      request: { budget: '20000' },
    })
  })

  it('has no terms and no contributions without a valid request', () => {
    expect(derive({ messages: [] })).toMatchObject({
      state: 'awaiting_request',
      terms: null,
      contributions: [],
      activatedAt: null,
    })
  })

  it('records when the grant was activated', () => {
    const ledger = derive({
      transfers: [credit(DONOR_A, 10_000n, 200), credit(DONOR_B, 10_000n, 300)],
      balance: 20_000n,
    })
    expect(ledger.activatedAt).toBe('300.000000001')
  })

  it('returns the same answer however often the same funding message is repeated', () => {
    const transfers = [credit(DONOR_A, 25_000n, 200)]
    const requested = theRequest()
    const without = derive({ transfers, balance: 25_000n, messages: [requested] })
    const withDuplicates = derive({
      transfers,
      balance: 25_000n,
      messages: [requested, funding(DONOR_A, '25000'), funding(DONOR_A, '25000')],
    })
    expect(withDuplicates).toEqual(without)
  })
})

describe('usdcTransfers', () => {
  it('keeps only successful transactions and only USDC, summed per account', () => {
    expect(
      usdcTransfers(
        [
          {
            transactionId: txId(DONOR_A, 200),
            consensusTimestamp: '200.000000001',
            result: 'SUCCESS',
            name: 'CRYPTOTRANSFER',
            memo: '',
            entityId: null,
            tokenTransfers: [
              { tokenId: USDC, account: DONOR_A, amount: -7_000n },
              { tokenId: USDC, account: DONOR_A, amount: -3_000n },
              { tokenId: USDC, account: GRANT, amount: 10_000n },
              { tokenId: '0.0.1', account: GRANT, amount: 99n },
            ],
          },
          {
            transactionId: txId(DONOR_B, 300),
            consensusTimestamp: '300.000000001',
            result: 'INSUFFICIENT_TOKEN_BALANCE',
            name: 'CRYPTOTRANSFER',
            memo: '',
            entityId: null,
            tokenTransfers: [{ tokenId: USDC, account: GRANT, amount: 5n }],
          },
        ],
        USDC,
      ),
    ).toEqual([
      {
        transactionId: txId(DONOR_A, 200),
        consensusTimestamp: '200.000000001',
        movements: [
          { account: DONOR_A, amount: -10_000n },
          { account: GRANT, amount: 10_000n },
        ],
      },
    ])
  })
})
