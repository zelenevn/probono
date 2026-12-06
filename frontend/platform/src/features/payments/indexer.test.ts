import { describe, expect, it } from 'vitest'
import { fromIndexer, indexerPaymentList, indexerReceiptList } from './indexer'

// Shaped like the live indexer's answers (backend/indexer/internal/server/openapi.json examples).
const PAYEE = '0.0.11716993'
const ESCROW = '0.0.11669075'
const TOPIC = '0.0.11730527'

const message = (txId: string, amount: string) => ({
  amount,
  model: 'claude-opus-5-5',
  modelHash: '0'.repeat(64),
  provider: 'test.providers.probono.eth',
  reqHash: 'cde0083bae8365dfe61d75e53defb87ea1fc2e835cb476c075fb09c3e7101423',
  resHash: '9ade579379acba1ce521440d7e726ea224a27d87916c14cf63a5c94c05dab058',
  seed: 0,
  tokensIn: 22,
  tokensOut: 69,
  txId,
  type: 'usage.receipt',
  v: 1,
})

const payment = (over: Record<string, unknown> = {}) => ({
  id: 2,
  txId: '0.0.7162784-1796419958-161429223',
  consensusTimestamp: '1796419963.693114944',
  settledAt: '2026-12-04T21:32:43.693114944Z',
  payer: ESCROW,
  payee: PAYEE,
  asset: '0.0.429274',
  amount: { value: '12500', decimals: 6, symbol: 'USDC' },
  status: 'matched',
  receipt: { sequence: 9, consensusTimestamp: '1796419966.644469104', postedBy: PAYEE },
  ...over,
})

const receipt = (over: Record<string, unknown> = {}) => ({
  id: 9,
  sequence: 9,
  consensusTimestamp: '1796419966.644469104',
  postedAt: '2026-12-04T21:32:46.644469104Z',
  postedBy: PAYEE,
  txId: '0.0.7162784-1796419958-161429223',
  amount: '12500',
  state: 'valid',
  reason: null,
  message: message('0.0.7162784-1796419958-161429223', '12500'),
  ...over,
})

const meta = {
  next: null,
  receiptTopic: TOPIC,
  receiptWindowSeconds: 300,
  indexedAt: '2026-12-04T21:36:33.544483406Z',
}

const payments = (list: unknown[], over: Record<string, unknown> = {}) =>
  indexerPaymentList.parse({ payments: list, ...meta, ...over })
const receipts = (list: unknown[], over: Record<string, unknown> = {}) =>
  indexerReceiptList.parse({ receipts: list, ...meta, ...over })

describe('indexer schemas', () => {
  it('parses a payment, with the amount as a bigint', () => {
    const [p] = payments([payment()]).payments
    expect(p?.amount).toEqual({ value: 12500n, decimals: 6, symbol: 'USDC' })
    expect(p?.status).toBe('matched')
  })

  it('accepts HBAR (asset 0.0.0), a null receipt and a null indexedAt', () => {
    const list = payments(
      [
        payment({
          asset: '0.0.0',
          amount: { value: '100000000', decimals: 8, symbol: 'HBAR' },
          status: 'settled',
          receipt: null,
        }),
      ],
      { indexedAt: null },
    )
    expect(list.indexedAt).toBeNull()
    expect(list.payments[0]?.asset).toBe('0.0.0')
  })

  it('accepts a paged answer with a next link', () => {
    expect(receipts([receipt()], { next: '/receipts?before=8&limit=2' }).next).toBe(
      '/receipts?before=8&limit=2',
    )
  })

  it.each([
    ['an unknown status', { payments: [payment({ status: 'pending' })], ...meta }],
    [
      'an amount that is not an integer',
      { payments: [payment({ amount: { value: '1.5', decimals: 6, symbol: 'USDC' } })], ...meta },
    ],
    ['a missing receipt topic', { payments: [], receiptWindowSeconds: 300, indexedAt: null }],
    ['a list that is not an array', { payments: {}, ...meta }],
  ])('rejects a payment list with %s', (_, raw) => {
    expect(indexerPaymentList.safeParse(raw).success).toBe(false)
  })

  it.each([
    ['an unknown reason', receipt({ state: 'invalid', reason: 'expired' })],
    ['an invalid receipt without a reason', receipt({ state: 'invalid', reason: null })],
    ['a valid receipt with a reason', receipt({ reason: 'late' })],
  ])('rejects a receipt with %s', (_, raw) => {
    expect(indexerReceiptList.safeParse({ receipts: [raw], ...meta }).success).toBe(false)
  })
})

describe('fromIndexer', () => {
  it("keeps the payment's grantId, null when the indexer leaves it out", () => {
    const page = fromIndexer(
      payments([
        payment({ grantId: 'grant-0d00bb7099fc8528' }),
        payment({ txId: '0.0.7162784-1796419947-845026300' }),
      ]),
      receipts([]),
    )
    expect(page.payments.map((p) => p.grantId)).toEqual(['grant-0d00bb7099fc8528', null])
  })

  it('maps the indexer states onto the page', () => {
    const page = fromIndexer(
      payments([
        payment(),
        payment({ txId: '0.0.7162784-1796419947-845026300', status: 'settled', receipt: null }),
        payment({ txId: '0.0.7162784-1796419900-000000001', status: 'unmatched', receipt: null }),
      ]),
      receipts([]),
    )
    expect(page.payments.map((p) => [p.state, p.receipt])).toEqual([
      ['matched', 9],
      ['awaiting', null],
      ['unmatched', null],
    ])
    expect(page.payments[0]).toMatchObject({
      txId: '0.0.7162784-1796419958-161429223',
      consensusAt: 1796419963693,
      payer: ESCROW,
      payee: PAYEE,
      amount: 12500n,
      unit: { decimals: 6, symbol: 'USDC' },
    })
    expect(page.windowMs).toBe(300_000)
    expect(page.receiptTopic).toBe(TOPIC)
  })

  it("keeps the indexer's verdict on each receipt, with the paid amount's unit when known", () => {
    const page = fromIndexer(
      payments([payment()]),
      receipts([
        receipt(),
        receipt({
          sequence: 7,
          txId: '0.0.7162784-1796400000-000000007',
          amount: '10000',
          state: 'invalid',
          reason: 'no_transfer',
          message: message('0.0.7162784-1796400000-000000007', '10000'),
        }),
      ]),
    )
    expect(page.receipts.map((r) => [r.sequence, r.problem, r.unit?.symbol ?? null])).toEqual([
      [9, null, 'USDC'],
      [7, 'no_transfer', null],
    ])
    expect(page.receipts[0]?.body.model).toBe('claude-opus-5-5')
    expect(page.ignored).toBe(0)
  })

  it('handles no payments and only invalid receipts, as with HBAR payments today', () => {
    const page = fromIndexer(
      payments([]),
      receipts(
        [1, 2, 3].map((n) => receipt({ sequence: n, state: 'invalid', reason: 'no_transfer' })),
      ),
    )
    expect(page.payments).toEqual([])
    expect(page.receipts.every((r) => r.problem === 'no_transfer')).toBe(true)
  })

  it('counts a message that is not a usage.receipt as ignored', () => {
    const page = fromIndexer(payments([]), receipts([receipt({ message: { hello: 'world' } })]))
    expect(page.receipts).toEqual([])
    expect(page.ignored).toBe(1)
  })

  it('reports the older indexedAt, or null while either list is still starting', () => {
    const later = { indexedAt: '2026-12-04T21:37:33Z' }
    expect(fromIndexer(payments([], later), receipts([])).indexedAt).toBe(meta.indexedAt)
    expect(fromIndexer(payments([]), receipts([], { indexedAt: null })).indexedAt).toBeNull()
  })
})
