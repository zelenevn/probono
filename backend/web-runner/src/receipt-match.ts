import type { TopicMessage, TopicRead, UsageReceipt } from '@probono/shared'
import type { ReceiptState } from './call-log.ts'

export type PaidFacts = {
  transactionId: string
  reqHash: string
  resHash: string | null
  amount: string
}

type ReceiptEntry = TopicMessage & { message: UsageReceipt }

function receiptFor(entry: TopicMessage, transactionId: string): entry is ReceiptEntry {
  return entry.message.type === 'usage.receipt' && entry.message.txId === transactionId
}

function unreadNote(count: number): string[] {
  if (count === 0) return []
  return [`${count} ${count === 1 ? 'message' : 'messages'} on the log could not be read`]
}

export function matchReceipt(paid: PaidFacts, log: TopicRead): ReceiptState {
  const found = log.messages.find((entry) => receiptFor(entry, paid.transactionId))
  if (!found) {
    const unread = log.rejected.length
    return {
      status: unread > 0 ? 'unreadable' : 'missing',
      sequenceNumber: null,
      mismatches: unreadNote(unread),
    }
  }
  const compared: [string, string | null, string][] = [
    ['reqHash', paid.reqHash, found.message.reqHash],
    ['resHash', paid.resHash, found.message.resHash],
    ['amount', paid.amount, found.message.amount],
  ]
  const mismatches = compared.filter(([, mine, theirs]) => mine !== theirs).map(([field]) => field)
  return {
    status: mismatches.length === 0 ? 'matched' : 'mismatched',
    sequenceNumber: found.sequenceNumber,
    mismatches,
  }
}
