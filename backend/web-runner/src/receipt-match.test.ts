import type { TopicRead } from '@probono/shared'
import { describe, expect, it } from 'vitest'
import type { ReceiptState } from './call-log.ts'
import { matchReceipt, type PaidFacts } from './receipt-match.ts'

const transactionId = '0.0.7162784-1796493278-801607583'
const paid: PaidFacts = {
  transactionId,
  reqHash: 'a'.repeat(64),
  resHash: 'b'.repeat(64),
  amount: '10000',
}

function receipt(
  fields: Partial<{ txId: string; reqHash: string; resHash: string; amount: string }>,
) {
  return {
    sequenceNumber: 4,
    consensusTimestamp: '1796388464.000000000',
    payer: '0.0.800',
    message: {
      v: 1,
      type: 'usage.receipt',
      txId: transactionId,
      provider: 'gw.providers.probono.eth',
      model: 'm-1',
      reqHash: paid.reqHash,
      resHash: paid.resHash,
      amount: paid.amount,
      ...fields,
    } as never,
  }
}

const rejected = [{ sequenceNumber: 3, consensusTimestamp: '1', payer: '0.0.1', reason: 'bad' }]

const cases: { name: string; log: TopicRead; expected: ReceiptState }[] = [
  {
    name: 'missing when no receipt names the transaction',
    log: { messages: [receipt({ txId: '0.0.1-1-1' })], rejected: [], nextSequence: 5 },
    expected: { status: 'missing', sequenceNumber: null, mismatches: [] },
  },
  {
    name: 'unreadable when it is not found and messages could not be read',
    log: { messages: [], rejected: rejected as never, nextSequence: 4 },
    expected: {
      status: 'unreadable',
      sequenceNumber: null,
      mismatches: ['1 message on the log could not be read'],
    },
  },
  {
    name: 'matched when all three fields agree',
    log: { messages: [receipt({})], rejected: rejected as never, nextSequence: 5 },
    expected: { status: 'matched', sequenceNumber: 4, mismatches: [] },
  },
  {
    name: 'mismatched on the request hash',
    log: { messages: [receipt({ reqHash: 'c'.repeat(64) })], rejected: [], nextSequence: 5 },
    expected: { status: 'mismatched', sequenceNumber: 4, mismatches: ['reqHash'] },
  },
  {
    name: 'mismatched on the response hash',
    log: { messages: [receipt({ resHash: 'c'.repeat(64) })], rejected: [], nextSequence: 5 },
    expected: { status: 'mismatched', sequenceNumber: 4, mismatches: ['resHash'] },
  },
  {
    name: 'mismatched on the amount',
    log: { messages: [receipt({ amount: '20000' })], rejected: [], nextSequence: 5 },
    expected: { status: 'mismatched', sequenceNumber: 4, mismatches: ['amount'] },
  },
]

describe('matchReceipt', () => {
  it.each(cases)('is $name', ({ log, expected }) => {
    expect(matchReceipt(paid, log)).toEqual(expected)
  })
})
