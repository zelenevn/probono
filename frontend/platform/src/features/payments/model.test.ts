import { describe, expect, it } from 'vitest'
import {
  consensusToMs,
  decodeReceipts,
  extractPayments,
  type MirrorTopicMessage,
  type MirrorTransaction,
  matchReceipts,
  type Payment,
  RECEIPT_WINDOW_MS,
  type Receipt,
  type UsageReceipt,
} from './model'

const USDC = '0.0.429274'
const PAYEE = '0.0.11718303'
const OTHER_PAYEE = '0.0.4901002'
const PAYER = '0.0.11700642'

const tx = (over: Partial<MirrorTransaction> = {}): MirrorTransaction => ({
  transaction_id: '0.0.7162784-1796387211-563884137',
  consensus_timestamp: '1796387218.739204104',
  result: 'SUCCESS',
  token_transfers: [
    { token_id: USDC, account: PAYER, amount: -10000 },
    { token_id: USDC, account: PAYEE, amount: 10000 },
  ],
  ...over,
})

describe('consensusToMs', () => {
  it('keeps millisecond precision', () => {
    expect(consensusToMs('1796387218.739204104')).toBe(1796387218739)
    expect(consensusToMs('1796387218.5')).toBe(1796387218500)
  })
})

describe('extractPayments', () => {
  const payees = new Set([PAYEE, OTHER_PAYEE])

  it('reads a USDC credit to a provider with its payer', () => {
    expect(extractPayments([tx()], payees, USDC)).toEqual([
      {
        txId: '0.0.7162784-1796387211-563884137',
        consensusTimestamp: '1796387218.739204104',
        consensusAt: 1796387218739,
        payer: PAYER,
        payee: PAYEE,
        amount: 10000n,
      },
    ])
  })

  it('ignores failed, HBAR-only, other-token and outgoing transfers', () => {
    const list = [
      tx({ transaction_id: 'a', result: 'INSUFFICIENT_TOKEN_BALANCE' }),
      tx({ transaction_id: 'b', token_transfers: [] }),
      tx({
        transaction_id: 'c',
        token_transfers: [
          { token_id: '0.0.1', account: PAYER, amount: -5 },
          { token_id: '0.0.1', account: PAYEE, amount: 5 },
        ],
      }),
      tx({
        transaction_id: 'd',
        token_transfers: [
          { token_id: USDC, account: PAYEE, amount: -10 },
          { token_id: USDC, account: PAYER, amount: 10 },
        ],
      }),
    ]
    expect(extractPayments(list, payees, USDC)).toEqual([])
  })

  it('deduplicates by transaction ID and sorts newest first', () => {
    const older = tx({ transaction_id: 'old', consensus_timestamp: '1796380000.000000000' })
    const list = [older, tx(), tx(), older]
    expect(extractPayments(list, payees, USDC).map((p) => p.txId)).toEqual([
      '0.0.7162784-1796387211-563884137',
      'old',
    ])
  })

  it('accepts amounts as strings', () => {
    const t = tx({
      token_transfers: [
        { token_id: USDC, account: PAYER, amount: '-25000' },
        { token_id: USDC, account: PAYEE, amount: '25000' },
      ],
    })
    expect(extractPayments([t], payees, USDC)[0]?.amount).toBe(25000n)
  })
})

const body = (over: Partial<UsageReceipt> = {}): UsageReceipt => ({
  v: 1,
  type: 'usage.receipt',
  provider: 'open-models.providers.probono.eth',
  txId: '0.0.7162784-1796387211-563884137',
  model: 'llama-3.3-70b',
  modelHash: 'f'.repeat(64),
  seed: 42,
  tokensIn: 812,
  tokensOut: 256,
  amount: '10000',
  reqHash: '0'.repeat(64),
  resHash: '1'.repeat(64),
  ...over,
})

const message = (seq: number, content: unknown): MirrorTopicMessage => ({
  sequence_number: seq,
  consensus_timestamp: `${1796387300 + seq}.000000000`,
  payer_account_id: '0.0.11718303',
  message: btoa(
    String.fromCharCode(
      ...new TextEncoder().encode(typeof content === 'string' ? content : JSON.stringify(content)),
    ),
  ),
})

describe('decodeReceipts', () => {
  it('keeps valid receipts and counts everything else as ignored', () => {
    const { receipts, ignored } = decodeReceipts([
      message(1, body()),
      message(2, 'not json'),
      message(3, { ...body(), extra: true }),
      message(4, { ...body(), amount: 10000 }),
      message(5, { v: 1, type: 'audit.result' }),
      { ...message(6, body()), message: '%%%not base64' },
      { ...message(7, body()), chunk_info: { number: 1, total: 2 } },
      message(8, body({ grantId: 'protein-fold-01', txId: '0.0.7162784-1796387211-000000001' })),
    ])
    expect(receipts.map((r) => r.sequence)).toEqual([8, 1])
    expect(ignored).toBe(6)
    expect(receipts[1]?.body.model).toBe('llama-3.3-70b')
    expect(receipts[1]?.consensusAt).toBe(1796387301000)
  })

  it('rejects invalid UTF-8', () => {
    const bad = { ...message(1, body()), message: btoa('\xff\xfe{}') }
    expect(decodeReceipts([bad])).toEqual({ receipts: [], ignored: 1 })
  })
})

describe('matchReceipts', () => {
  const settledAt = 1_796_387_218_739
  const payment: Payment = {
    txId: '0.0.7162784-1796387211-563884137',
    consensusTimestamp: '1796387218.739204104',
    consensusAt: settledAt,
    payer: PAYER,
    payee: PAYEE,
    amount: 10000n,
  }
  const providerAccounts = new Map([
    ['open-models.providers.probono.eth', PAYEE],
    ['retired-node.providers.probono.eth', PAYEE],
    ['test.providers.probono.eth', OTHER_PAYEE],
  ])
  const receipt = (sequence: number, over: Partial<UsageReceipt> = {}): Receipt => ({
    sequence,
    consensusAt: settledAt + sequence * 1000,
    postedBy: PAYEE,
    body: body(over),
  })
  const run = (receipts: Receipt[], now = settledAt + 60_000, payments = [payment]) =>
    matchReceipts({ payments, receipts, providerAccounts, now })

  it('is awaiting inside the window and unmatched after it', () => {
    expect(run([]).payments[0]?.state).toBe('awaiting')
    expect(run([], settledAt + RECEIPT_WINDOW_MS - 1).payments[0]?.state).toBe('awaiting')
    expect(run([], settledAt + RECEIPT_WINDOW_MS).payments[0]?.state).toBe('unmatched')
  })

  it('matches a receipt from the payee for the same amount, also after the window', () => {
    const result = run([receipt(1)], settledAt + 2 * RECEIPT_WINDOW_MS)
    expect(result.payments[0]).toMatchObject({ state: 'matched', receipt: 1 })
    expect(result.receipts[0]?.problem).toBeNull()
  })

  it('accepts any provider name that holds the credited account', () => {
    const result = run([receipt(1, { provider: 'retired-node.providers.probono.eth' })])
    expect(result.payments[0]?.state).toBe('matched')
  })

  it('ignores a second receipt for the same transaction', () => {
    const result = run([receipt(2), receipt(1)])
    expect(result.payments[0]).toMatchObject({ state: 'matched', receipt: 1 })
    expect(result.receipts.map((r) => [r.sequence, r.problem])).toEqual([
      [2, 'duplicate'],
      [1, null],
    ])
  })

  it('rejects receipts from another provider, for another amount or naming no payment', () => {
    const result = run(
      [
        receipt(1, { provider: 'test.providers.probono.eth' }),
        receipt(2, { provider: 'unknown.providers.probono.eth' }),
        receipt(3, { amount: '20000' }),
        receipt(4, { txId: '0.0.7162784-1796387211-000000009' }),
      ],
      settledAt + RECEIPT_WINDOW_MS + 1,
    )
    expect(result.receipts.map((r) => r.problem)).toEqual([
      'wrong-provider',
      'wrong-provider',
      'wrong-amount',
      'no-payment',
    ])
    expect(result.payments[0]?.state).toBe('unmatched')
  })

  it('lets a valid receipt match after an invalid one for the same transaction', () => {
    const result = run([receipt(1, { amount: '1' }), receipt(2)])
    expect(result.payments[0]).toMatchObject({ state: 'matched', receipt: 2 })
    expect(result.receipts.map((r) => r.problem)).toEqual(['wrong-amount', null])
  })
})
