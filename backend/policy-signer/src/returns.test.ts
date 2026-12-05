import { describe, expect, it } from 'vitest'
import {
  BUDGET,
  contribution,
  DONOR_A,
  DONOR_B,
  DONOR_C,
  derive,
  GRANT_ID,
  OPERATOR,
  payment,
  requested,
  resultPosted,
  returned,
} from '../test/support/closing.ts'
import type { Contribution } from './grant-state.ts'
import { parseReturnMemo, returnMemo, unspentShares } from './returns.ts'

const HEDERA_MEMO_LIMIT_BYTES = 100

function accepted(...amounts: bigint[]): Contribution[] {
  return amounts.map((amount, index) => ({
    transactionId: `0.0.80${index}-200-000000000`,
    consensusTimestamp: `${200 + index}.000000001`,
    contributor: `0.0.80${index}`,
    amount,
    accepted: amount,
    excess: 0n,
  }))
}

describe('the return memo', () => {
  it('names the kind of step and the grant', () => {
    expect(returnMemo('excess', GRANT_ID)).toBe('probono:return:excess:grant-close-01')
    expect(returnMemo('expired', GRANT_ID)).toBe('probono:return:expired:grant-close-01')
    expect(returnMemo('unspent', GRANT_ID)).toBe('probono:return:unspent:grant-close-01')
  })

  it('reads back what it wrote', () => {
    expect(parseReturnMemo(returnMemo('unspent', GRANT_ID))).toEqual({
      kind: 'unspent',
      grantId: GRANT_ID,
    })
  })

  it.each([
    '',
    'refund',
    'probono:return:other:grant-close-01',
    'probono:return:excess:',
    'probono:return:excess:GRANT',
    ' probono:return:excess:grant-close-01',
    'probono:return:excess:grant-close-01 ',
  ])('does not read %j', (memo) => {
    expect(parseReturnMemo(memo)).toBeNull()
  })

  it('fits the Hedera memo limit with the longest grant ID', () => {
    const longest = returnMemo('expired', 'a'.repeat(40))
    expect(Buffer.byteLength(longest)).toBeLessThanOrEqual(HEDERA_MEMO_LIMIT_BYTES)
  })
})

describe('unspentShares', () => {
  it.each([
    {
      name: 'even shares',
      accepted: [10_000n, 10_000n],
      unspent: 5_000n,
      shares: [2_500n, 2_500n],
    },
    {
      name: 'the rounding remainder goes to the first contribution',
      accepted: [7_001n, 6_999n, 6_000n],
      unspent: 10_000n,
      shares: [3_501n, 3_499n, 3_000n],
    },
    {
      name: 'a remainder of more than one unit',
      accepted: [1n, 1n, 1n],
      unspent: 2n,
      shares: [2n, 0n, 0n],
    },
    { name: 'nothing unspent', accepted: [5_000n, 15_000n], unspent: 0n, shares: [0n, 0n] },
    { name: 'no contributions', accepted: [], unspent: 0n, shares: [] },
  ])('$name', ({ accepted: amounts, unspent, shares }) => {
    const result = unspentShares(accepted(...amounts), unspent)
    expect(result).toEqual(shares)
    expect(result.reduce((total, share) => total + share, 0n)).toBe(unspent)
  })

  it('gives the remainder to the first contribution that was accepted', () => {
    expect(unspentShares(accepted(0n, 2n, 1n), 2n)).toEqual([0n, 2n, 0n])
  })
})

describe('the returns the derivation reads from the ledger', () => {
  const overfunded = [contribution(DONOR_A, 15_000n, 200), contribution(DONOR_B, 10_000n, 300)]

  it('lists operator debits out of the grant as returns, with their memo', () => {
    const ledger = derive({
      transfers: [...overfunded, returned('excess', [[DONOR_B, 5_000n]], 400)],
      messages: [requested],
      now: 500,
    })
    expect(ledger.returns).toEqual([
      {
        transactionId: `${OPERATOR}-400-000000000`,
        consensusTimestamp: '400.000000001',
        memo: 'probono:return:excess:grant-close-01',
        label: { kind: 'excess', grantId: GRANT_ID },
        credits: [{ account: DONOR_B, amount: 5_000n }],
      },
    ])
  })

  it('works out how much of each contribution was returned', () => {
    const ledger = derive({
      transfers: [...overfunded, returned('excess', [[DONOR_B, 5_000n]], 400)],
      messages: [requested],
      now: 500,
    })
    expect(ledger.contributionReturns).toEqual([
      {
        transactionId: `${DONOR_A}-200-000000000`,
        contributor: DONOR_A,
        excessDue: 0n,
        refundDue: 15_000n,
        returnedExcess: 0n,
        returnedRefund: 0n,
      },
      {
        transactionId: `${DONOR_B}-300-000000000`,
        contributor: DONOR_B,
        excessDue: 5_000n,
        refundDue: 5_000n,
        returnedExcess: 5_000n,
        returnedRefund: 0n,
      },
    ])
    expect(ledger.returnProblems).toEqual([])
  })

  it('fills a donor’s contributions in order, excess first', () => {
    const ledger = derive({
      transfers: [
        contribution(DONOR_A, 5_000n, 200),
        contribution(DONOR_A, 20_000n, 210),
        payment(10_000n, 300),
        returned('unspent', [[DONOR_A, 15_000n]], 600),
      ],
      messages: [requested, resultPosted(500)],
      now: 700,
    })
    expect(
      ledger.contributionReturns.map((entry) => [entry.returnedExcess, entry.returnedRefund]),
    ).toEqual([
      [0n, 2_500n],
      [5_000n, 7_500n],
    ])
    expect(ledger.returnProblems).toEqual([])
  })

  it('owes an expired grant’s contributions in full', () => {
    const ledger = derive({
      transfers: [contribution(DONOR_A, 6_000n, 200), contribution(DONOR_B, 1_000n, 1_050)],
      messages: [requested],
      now: 1_100,
    })
    expect(ledger.contributionReturns.map((entry) => [entry.excessDue, entry.refundDue])).toEqual([
      [0n, 6_000n],
      [1_000n, 0n],
    ])
  })

  it('owes an open grant nothing back', () => {
    const ledger = derive({
      transfers: [contribution(DONOR_A, 6_000n, 200)],
      messages: [requested],
      now: 500,
    })
    expect(ledger.contributionReturns).toMatchObject([{ excessDue: 0n, refundDue: 0n }])
  })

  it.each([
    {
      name: 'an excess return larger than the excess',
      transfer: returned('excess', [[DONOR_B, 5_001n]], 400),
      reason: 'more_than_owed',
    },
    {
      name: 'a return to an account that did not contribute',
      transfer: returned('excess', [[DONOR_C, 1n]], 400),
      reason: 'not_a_contributor',
    },
    {
      name: 'a return for another grant',
      transfer: returned('excess', [[DONOR_B, 5_000n]], 400, 'grant-close-02'),
      reason: 'another_grant',
    },
    {
      name: 'an operator debit without a return memo',
      transfer: { ...returned('excess', [[DONOR_B, 5_000n]], 400), memo: '' },
      reason: 'unrecognised_memo',
    },
  ])('reports $name as a problem', ({ transfer, reason }) => {
    const ledger = derive({ transfers: [...overfunded, transfer], messages: [requested], now: 500 })
    expect(ledger.returnProblems).toEqual([{ transactionId: `${OPERATOR}-400-000000000`, reason }])
  })

  it('notes whether the result and grant.closed are on the feed', () => {
    const ledger = derive({
      transfers: [contribution(DONOR_A, BUDGET, 200)],
      messages: [requested, resultPosted(500)],
      now: 600,
    })
    expect(ledger).toMatchObject({ resultPosted: true, closedPosted: false })
  })
})
