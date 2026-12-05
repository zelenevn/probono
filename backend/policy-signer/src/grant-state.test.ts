import type { GrantRequest, Message, TopicMessage } from '@probono/shared'
import { describe, expect, it } from 'vitest'
import {
  type Contribution,
  type Debit,
  deriveGrantState,
  type GrantLedger,
  type GrantStateInput,
  type IrregularCredit,
  type SpendingRefusal,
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
    plan: [{ provider: 'node-1.providers.probono.eth', model: 'm', calls: 2, unitPrice: '10000' }],
    budget: '20000',
    fundBy: FUND_BY,
    spendBy: SPEND_BY,
    account: GRANT,
    ...overrides,
  }
}

function posted(message: Message, payer: string, seconds: number): TopicMessage {
  return { sequenceNumber: seconds, consensusTimestamp: `${seconds}.000000000`, payer, message }
}

const theRequest = posted(request(), LAB, 100)
const closedBy = (payer: string) =>
  posted({ v: 1, type: 'grant.closed', grantId: GRANT_ID, spent: '0', refunds: [] }, payer, 1_500)
const resultBy = (payer: string) =>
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
const funding = (donor: string, amount: string, seconds: number) =>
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
    seconds,
  )

function txId(payer: string, seconds: number) {
  return `${payer}-${seconds}-000000000`
}

function credit(from: string, amount: bigint, seconds: number, nanos = '000000001'): UsdcTransfer {
  return {
    transactionId: txId(from, seconds),
    consensusTimestamp: `${seconds}.${nanos}`,
    memo: '',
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
    memo: '',
    movements: [
      { account: GRANT, amount: -amount },
      { account: to, amount },
    ],
  }
}

function grantMovement(transfer: UsdcTransfer): bigint {
  return transfer.movements
    .filter((movement) => movement.account === GRANT)
    .reduce((total, movement) => total + movement.amount, 0n)
}

function counterparties(transfer: UsdcTransfer, debited: boolean): string[] {
  return transfer.movements
    .filter((m) => m.account !== GRANT && (debited ? m.amount < 0n : m.amount > 0n))
    .map((m) => m.account)
    .sort()
}

function contributionOf(transfer: UsdcTransfer, accepted: bigint): Contribution {
  const amount = grantMovement(transfer)
  return {
    transactionId: transfer.transactionId,
    consensusTimestamp: transfer.consensusTimestamp,
    contributor: counterparties(transfer, true)[0] ?? '',
    amount,
    accepted,
    excess: amount - accepted,
  }
}

function irregularOf(transfer: UsdcTransfer, reason: IrregularCredit['reason']): IrregularCredit {
  return {
    transactionId: transfer.transactionId,
    consensusTimestamp: transfer.consensusTimestamp,
    amount: grantMovement(transfer),
    debited: counterparties(transfer, true),
    reason,
  }
}

function debitOf(transfer: UsdcTransfer): Debit {
  return {
    transactionId: transfer.transactionId,
    consensusTimestamp: transfer.consensusTimestamp,
    amount: -grantMovement(transfer),
    payer: transfer.transactionId.split('-')[0] ?? '',
    credited: counterparties(transfer, false),
  }
}

function reversed<T>(items: T[]): T[] {
  return [...items].reverse()
}

function rotatedReversed<T>(items: T[]): T[] {
  const [first, ...rest] = reversed(items)
  return first === undefined ? [] : [...rest, first]
}

type CaseInput = Partial<Omit<GrantStateInput, 'grant' | 'parties'>>

function derive(overrides: CaseInput = {}): GrantLedger {
  return deriveGrantState({
    grant: { grantId: GRANT_ID, accountId: GRANT, labAccountId: LAB },
    parties: { operatorAccountId: OPERATOR, facilitatorFeePayer: FEE_PAYER },
    transfers: [],
    messages: [theRequest],
    balance: 0n,
    now: 500,
    ...overrides,
  })
}

type Case = {
  name: string
  input: CaseInput
  expected: Partial<Omit<GrantLedger, 'terms'>>
}

const listFields = [
  'contributions',
  'irregular',
  'payments',
  'refunds',
  'unexpectedDebits',
] as const

function checkCase({ input, expected }: Case): void {
  const ledger = derive(input)
  const scalars = Object.fromEntries(
    Object.entries(expected).filter(
      ([field]) => !(listFields as readonly string[]).includes(field),
    ),
  )
  expect(ledger).toMatchObject(scalars)
  for (const field of listFields) {
    if (expected[field] !== undefined) expect(ledger[field]).toEqual(expected[field])
  }
}

const a20 = credit(DONOR_A, 20_000n, 200)
const a15 = credit(DONOR_A, 15_000n, 200)
const a25 = credit(DONOR_A, 25_000n, 200)
const a10 = credit(DONOR_A, 10_000n, 200)
const b15 = credit(DONOR_B, 15_000n, 300)
const b5 = credit(DONOR_B, 5_000n, 300)
const bLate = credit(DONOR_B, 10_000n, FUND_BY, '000000001')
const bOnTime = credit(DONOR_B, 10_000n, FUND_BY, '000000000')
const aBeforeTerms = credit(DONOR_A, 20_000n, 50)
const b20 = credit(DONOR_B, 20_000n, 200)
const twoDebtors: UsdcTransfer = {
  transactionId: txId(DONOR_A, 200),
  consensusTimestamp: '200.000000001',
  memo: '',
  movements: [
    { account: DONOR_A, amount: -6_000n },
    { account: DONOR_B, amount: -4_000n },
    { account: GRANT, amount: 10_000n },
  ],
}
const payment = debit(FEE_PAYER, PROVIDER, 3_000n, 400)
const refund = debit(OPERATOR, DONOR_A, 15_000n, 1_100)
const strangerDebit = debit(STRANGER, STRANGER, 2_000n, 400)

const fundingCases: Case[] = [
  {
    name: 'funded exactly',
    input: { transfers: [a20], balance: 20_000n },
    expected: {
      state: 'active',
      spendingAllowed: true,
      accepted: 20_000n,
      excess: 0n,
      received: 20_000n,
      checkHolds: true,
      conserving: true,
      contributions: [contributionOf(a20, 20_000n)],
      irregular: [],
    },
  },
  {
    name: 'one transfer that overshoots',
    input: { transfers: [a25], balance: 25_000n },
    expected: {
      state: 'active',
      accepted: 20_000n,
      excess: 5_000n,
      checkHolds: true,
      contributions: [contributionOf(a25, 20_000n)],
    },
  },
  {
    name: 'two donors where the later one is partly excess',
    input: { transfers: [a10, b15], balance: 25_000n },
    expected: {
      state: 'active',
      accepted: 20_000n,
      excess: 5_000n,
      received: 25_000n,
      checkHolds: true,
      contributions: [contributionOf(a10, 10_000n), contributionOf(b15, 10_000n)],
    },
  },
  {
    name: 'contributions are ordered by consensus time, not by input order',
    input: { transfers: [b15, a10], balance: 25_000n },
    expected: { contributions: [contributionOf(a10, 10_000n), contributionOf(b15, 10_000n)] },
  },
  {
    name: 'a contribution after activation',
    input: { transfers: [a20, b5], balance: 25_000n },
    expected: {
      state: 'active',
      accepted: 20_000n,
      excess: 5_000n,
      contributions: [contributionOf(a20, 20_000n), contributionOf(b5, 0n)],
    },
  },
  {
    name: 'an irregular credit that debits several accounts',
    input: { transfers: [twoDebtors], balance: 10_000n },
    expected: {
      state: 'open',
      accepted: 0n,
      excess: 10_000n,
      received: 10_000n,
      checkHolds: true,
      contributions: [],
      irregular: [irregularOf(twoDebtors, 'not_one_debit')],
    },
  },
  {
    name: 'an irregular credit that arrives before the grant has terms',
    input: { transfers: [aBeforeTerms, b20], balance: 40_000n },
    expected: {
      state: 'active',
      accepted: 20_000n,
      excess: 20_000n,
      contributions: [contributionOf(b20, 20_000n)],
      irregular: [irregularOf(aBeforeTerms, 'before_terms')],
    },
  },
  {
    name: 'a transaction listed twice is counted once',
    input: { transfers: [a10, a10], balance: 10_000n },
    expected: {
      state: 'open',
      accepted: 10_000n,
      received: 10_000n,
      checkHolds: true,
      contributions: [contributionOf(a10, 10_000n)],
    },
  },
]

const deadlineCases: Case[] = [
  {
    name: 'underfunded before the deadline',
    input: { transfers: [a15], balance: 15_000n, now: 900 },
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
    input: { transfers: [a15], balance: 15_000n, now: FUND_BY + 1 },
    expected: {
      state: 'expired',
      spendingAllowed: false,
      accepted: 15_000n,
      excess: 0n,
      checkHolds: true,
      contributions: [contributionOf(a15, 15_000n)],
    },
  },
  {
    name: 'exactly at fundBy the grant is still open',
    input: { transfers: [a15], balance: 15_000n, now: FUND_BY },
    expected: { state: 'open' },
  },
  {
    name: 'a contribution after fundBy',
    input: { transfers: [a10, bLate], balance: 20_000n, now: FUND_BY + 100 },
    expected: {
      state: 'expired',
      spendingAllowed: false,
      accepted: 10_000n,
      excess: 10_000n,
      checkHolds: true,
      contributions: [contributionOf(a10, 10_000n), contributionOf(bLate, 0n)],
    },
  },
  {
    name: 'a contribution exactly at fundBy still counts and activates',
    input: { transfers: [a10, bOnTime], balance: 20_000n, now: FUND_BY + 100 },
    expected: { state: 'active', accepted: 20_000n, excess: 0n },
  },
  {
    name: 'spending stops once spendBy has passed',
    input: { transfers: [a20], balance: 20_000n, now: SPEND_BY + 1 },
    expected: { state: 'active', spendingAllowed: false },
  },
  {
    name: 'spending is still allowed at spendBy',
    input: { transfers: [a20], balance: 20_000n, now: SPEND_BY },
    expected: { state: 'active', spendingAllowed: true },
  },
]

const spendingCases: Case[] = [
  {
    name: 'a payment through the facilitator',
    input: { transfers: [a20, payment], balance: 17_000n },
    expected: {
      state: 'active',
      spendingAllowed: true,
      spent: 3_000n,
      refunded: 0n,
      unexpected: 0n,
      checkHolds: true,
      conserving: true,
      payments: [debitOf(payment)],
      refunds: [],
      unexpectedDebits: [],
    },
  },
  {
    name: 'a refund by the operator',
    input: { transfers: [a15, refund], balance: 0n, now: 1_200 },
    expected: {
      state: 'expired',
      spendingAllowed: false,
      spent: 0n,
      refunded: 15_000n,
      checkHolds: true,
      conserving: true,
      payments: [],
      refunds: [debitOf(refund)],
    },
  },
  {
    name: 'an unexpected debit',
    input: { transfers: [a20, strangerDebit], balance: 18_000n },
    expected: {
      state: 'active',
      spendingAllowed: false,
      spent: 0n,
      refunded: 0n,
      unexpected: 2_000n,
      checkHolds: true,
      conserving: false,
      payments: [],
      refunds: [],
      unexpectedDebits: [debitOf(strangerDebit)],
    },
  },
  {
    name: 'a balance the ledger does not explain, which does not stop spending',
    input: { transfers: [a20], balance: 19_000n },
    expected: { state: 'active', spendingAllowed: true, checkHolds: false, conserving: false },
  },
]

const messageCases: Case[] = [
  {
    name: 'a second grant.request with other terms',
    input: {
      messages: [theRequest, posted(request({ budget: '50000', fundBy: 5_000 }), LAB, 150)],
      transfers: [a25],
      balance: 25_000n,
    },
    expected: { state: 'active', accepted: 20_000n, excess: 5_000n },
  },
  {
    name: 'a grant.request from the wrong account',
    input: { messages: [posted(request(), STRANGER, 100)], transfers: [a20], balance: 20_000n },
    expected: {
      state: 'awaiting_request',
      spendingAllowed: false,
      accepted: 0n,
      excess: 20_000n,
      checkHolds: true,
      contributions: [],
      irregular: [irregularOf(a20, 'before_terms')],
    },
  },
  {
    name: 'a grant.request from the wrong account before the right one',
    input: {
      messages: [posted(request({ budget: '1' }), STRANGER, 90), theRequest],
      transfers: [a20],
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
      messages: [theRequest, funding(DONOR_A, '20000', 210), funding(DONOR_A, '20000', 211)],
      transfers: [a10],
      balance: 10_000n,
    },
    expected: {
      state: 'open',
      accepted: 10_000n,
      excess: 0n,
      contributions: [contributionOf(a10, 10_000n)],
    },
  },
  {
    name: 'grant.closed from the operator closes an active grant',
    input: { messages: [theRequest, closedBy(OPERATOR)], transfers: [a20], balance: 20_000n },
    expected: { state: 'closed', spendingAllowed: false },
  },
  {
    name: 'grant.closed from anyone else is ignored',
    input: { messages: [theRequest, closedBy(STRANGER)], transfers: [a20], balance: 20_000n },
    expected: { state: 'active', spendingAllowed: true },
  },
  {
    name: 'grant.closed on a grant that was never activated leaves it expired',
    input: {
      messages: [theRequest, closedBy(OPERATOR)],
      transfers: [credit(DONOR_A, 5_000n, 200)],
      balance: 5_000n,
      now: 1_600,
    },
    expected: { state: 'expired' },
  },
  {
    name: 'grant.result from the lab stops spending',
    input: { messages: [theRequest, resultBy(LAB)], transfers: [a20], balance: 20_000n },
    expected: { state: 'active', spendingAllowed: false },
  },
  {
    name: 'grant.result from anyone else does not stop spending',
    input: { messages: [theRequest, resultBy(STRANGER)], transfers: [a20], balance: 20_000n },
    expected: { state: 'active', spendingAllowed: true },
  },
]

const allCases = [...fundingCases, ...deadlineCases, ...spendingCases, ...messageCases]

describe('deriveGrantState', () => {
  describe('funding', () => {
    it.each(fundingCases)('$name', checkCase)
  })

  describe('deadlines', () => {
    it.each(deadlineCases)('$name', checkCase)
  })

  describe('money leaving the account', () => {
    it.each(spendingCases)('$name', checkCase)
  })

  describe('topic messages', () => {
    it.each(messageCases)('$name', checkCase)
  })

  it.each(allCases)('$name gives the same result for shuffled input', ({ input }) => {
    const messages = input.messages ?? [theRequest]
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
      messages: [theRequest, posted(request({ budget: '50000' }), LAB, 150)],
    })
    expect(ledger.terms).toEqual({
      budget: 20_000n,
      fundBy: FUND_BY,
      spendBy: SPEND_BY,
      sequenceNumber: 100,
      consensusTimestamp: '100.000000000',
      request: request(),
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
    expect(derive({ transfers: [a10, b15], balance: 25_000n }).activatedAt).toBe('300.000000001')
  })

  it('returns the same answer however often the same funding message is repeated', () => {
    const without = derive({ transfers: [a25], balance: 25_000n, messages: [theRequest] })
    const withDuplicates = derive({
      transfers: [a25],
      balance: 25_000n,
      messages: [theRequest, funding(DONOR_A, '25000', 210), funding(DONOR_A, '25000', 211)],
    })
    expect(withDuplicates).toEqual(without)
  })
})

describe('spendingRefusal', () => {
  const spendingRefusalCases: {
    name: string
    input: CaseInput
    refusal: SpendingRefusal | null
  }[] = [
    {
      name: 'none on an active grant inside its deadline',
      input: { transfers: [a20], balance: 20_000n },
      refusal: null,
    },
    {
      name: 'grant_not_active before the grant is funded',
      input: { transfers: [a10], balance: 10_000n },
      refusal: 'grant_not_active',
    },
    {
      name: 'grant_not_active once the operator has closed the grant',
      input: { messages: [theRequest, closedBy(OPERATOR)], transfers: [a20], balance: 20_000n },
      refusal: 'grant_not_active',
    },
    {
      name: 'grant_not_active without terms',
      input: { messages: [], transfers: [a20], balance: 20_000n },
      refusal: 'grant_not_active',
    },
    {
      name: 'grant_past_spend_by one second after spendBy',
      input: { transfers: [a20], balance: 20_000n, now: SPEND_BY + 1 },
      refusal: 'grant_past_spend_by',
    },
    {
      name: 'grant_result_posted once the lab posted its result',
      input: { messages: [theRequest, resultBy(LAB)], transfers: [a20], balance: 20_000n },
      refusal: 'grant_result_posted',
    },
    {
      name: 'grant_unexpected_debit after a debit nobody may make',
      input: { transfers: [a20, strangerDebit], balance: 18_000n },
      refusal: 'grant_unexpected_debit',
    },
  ]

  it.each(spendingRefusalCases)('is $name', ({ input, refusal }) => {
    const ledger = derive(input)
    expect(ledger.spendingRefusal).toBe(refusal)
    expect(ledger.spendingAllowed).toBe(refusal === null)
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
        memo: '',
        movements: [
          { account: DONOR_A, amount: -10_000n },
          { account: GRANT, amount: 10_000n },
        ],
      },
    ])
  })

  it('carries the transaction memo', () => {
    const [transfer] = usdcTransfers(
      [
        {
          transactionId: txId(OPERATOR, 400),
          consensusTimestamp: '400.000000001',
          result: 'SUCCESS',
          name: 'CRYPTOTRANSFER',
          memo: 'probono:return:excess:grant-test-01',
          entityId: null,
          tokenTransfers: [
            { tokenId: USDC, account: GRANT, amount: -5n },
            { tokenId: USDC, account: DONOR_A, amount: 5n },
          ],
        },
      ],
      USDC,
    )
    expect(transfer?.memo).toBe('probono:return:excess:grant-test-01')
  })
})
