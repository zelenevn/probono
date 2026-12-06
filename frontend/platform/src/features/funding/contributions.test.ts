import { describe, expect, it } from 'vitest'
import type { GrantSummary } from '../grants/api'
import { decodeMemo } from '../grants/derive'
import { myContributions, payerOf, returnKind, totals } from './contributions'

const usdc = (value: bigint) => ({ value, decimals: 6, symbol: 'USDC' })
const ME = '0.0.5001'
const OPERATOR = '0.0.11700642'

const grant = (over: Record<string, unknown>) =>
  ({
    id: 'grant-a1',
    title: 'Grant A',
    status: 'closed',
    budget: usdc(10n),
    report: null,
    contributions: [],
    refunds: [],
    ...over,
  }) as unknown as GrantSummary

describe('return memos', () => {
  it('reads the kind only for this grant', () => {
    expect(returnKind('probono:return:unspent:grant-a1', 'grant-a1')).toBe('unspent')
    expect(returnKind('probono:return:expired:grant-a1', 'grant-a1')).toBe('expired')
    expect(returnKind('probono:return:excess:grant-b2', 'grant-a1')).toBeNull()
    expect(returnKind('thanks', 'grant-a1')).toBeNull()
    expect(returnKind(null, 'grant-a1')).toBeNull()
  })

  it('decodes Mirror Node memo_base64', () => {
    expect(decodeMemo(btoa('probono:return:excess:grant-a1'))).toBe(
      'probono:return:excess:grant-a1',
    )
    expect(decodeMemo('')).toBeNull()
    expect(decodeMemo(null)).toBeNull()
  })

  it('takes the fee payer from the transaction ID', () => {
    expect(payerOf(`${OPERATOR}-1796421224-097846332`)).toBe(OPERATOR)
    expect(payerOf(`${OPERATOR}@1796421224.097846332`)).toBe(OPERATOR)
  })
})

describe('myContributions', () => {
  const grants = [
    grant({
      contributions: [
        {
          donor: ME,
          amount: usdc(6n),
          refund: usdc(2n),
          excess: null,
          txIds: [`${ME}-1796400000-000000001`],
        },
        { donor: '0.0.7', amount: usdc(4n), refund: null, txIds: [] },
      ],
      refunds: [
        {
          txId: `${OPERATOR}-1796500000-000000001`,
          to: ME,
          amount: usdc(2n),
          at: '2026-12-05T10:00:00Z',
          memo: 'probono:return:unspent:grant-a1',
        },
        {
          txId: `${OPERATOR}-1796500000-000000001`,
          to: '0.0.7',
          amount: usdc(1n),
          at: '2026-12-05T10:00:00Z',
          memo: 'probono:return:unspent:grant-a1',
        },
      ],
    }),
    grant({ id: 'grant-b2', contributions: [{ donor: '0.0.7', amount: usdc(5n), refund: null }] }),
    // A sample list entry has no ledger rows and is skipped.
    { id: 'sample', title: 'Sample', status: 'open', budget: usdc(1n) } as unknown as GrantSummary,
  ]

  it('keeps only the wallet’s transfers and returns', () => {
    const rows = myContributions(grants, ME)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      grantId: 'grant-a1',
      gave: usdc(6n),
      txIds: [`${ME}-1796400000-000000001`],
      refunds: [{ amount: usdc(2n), kind: 'unspent', paidBy: OPERATOR }],
    })
    expect(totals(rows, usdc(0n))).toEqual({ gave: usdc(6n), returned: usdc(2n) })
  })

  it('takes a sample grant’s refund share from its contribution row', () => {
    const sample = grant({
      id: '0142',
      report: { url: '/r.pdf' },
      contributions: [{ donor: ME, amount: usdc(20n), refund: usdc(3n) }],
      refunds: undefined,
      refund: {
        state: 'sent',
        amount: usdc(9n),
        txId: '0.0.4851290-1764957840-004417902',
        sentAt: '2025-12-05T18:04:00Z',
      },
    })
    expect(myContributions([sample], ME)).toEqual([
      expect.objectContaining({
        grantId: '0142',
        hasResult: true,
        refunds: [
          {
            txId: '0.0.4851290-1764957840-004417902',
            amount: usdc(3n),
            at: '2025-12-05T18:04:00Z',
            kind: 'unspent',
            memo: null,
            paidBy: '0.0.4851290',
          },
        ],
      }),
    ])
  })

  it('is empty for an account that never gave', () => {
    expect(myContributions(grants, '0.0.999')).toEqual([])
  })
})
