import { z } from 'zod'
import { amount, hederaAccountId, hederaTxId, isoDate } from '../../integrations/indexer'
import {
  consensusToMs,
  type MatchedPayment,
  type PaymentState,
  type Receipt,
  usageReceipt,
} from './model'

/**
 * The Probono indexer's payments and receipts (T09, backend/indexer/internal/server/openapi.json),
 * as Zod schemas and a pure mapping onto the payments page. No fetching here: source.ts reads.
 *
 * The indexer works the states out itself: which payment a receipt matches, and why a receipt
 * does not count. This page shows its answers and does not match anything again.
 */

const consensusTimestamp = z.string().regex(/^\d+\.\d{1,9}$/)

/** The rules the states were worked out by, and the time the list is complete up to. */
const listMeta = {
  receiptTopic: hederaAccountId,
  receiptWindowSeconds: z.number().int().positive(),
  /** null until the indexer has read every source once after a start. */
  indexedAt: isoDate.nullable(),
  /** Path of the next, older page; null on the last. */
  next: z.string().nullish(),
}

export const indexerPaymentStatus = z.enum(['settled', 'matched', 'unmatched'])

export const indexerPayment = z.object({
  /** The grant whose account paid, when the indexer knows it. */
  grantId: z.string().min(1).nullish(),
  txId: hederaTxId,
  consensusTimestamp,
  settledAt: isoDate,
  /** The escrow account the payment went out of. */
  payer: hederaAccountId,
  /** The account paid, a provider's. */
  payee: hederaAccountId,
  /** The token paid in; 0.0.0 is HBAR. */
  asset: hederaAccountId,
  amount,
  status: indexerPaymentStatus,
  receipt: z
    .object({
      sequence: z.number().int().nonnegative(),
      consensusTimestamp,
      postedBy: hederaAccountId,
    })
    .nullable(),
})
export type IndexerPayment = z.infer<typeof indexerPayment>

export const indexerPaymentList = z.object({ payments: z.array(indexerPayment), ...listMeta })
export type IndexerPaymentList = z.infer<typeof indexerPaymentList>

export const indexerReceiptReason = z.enum([
  'no_transfer',
  'not_from_payee',
  'amount_mismatch',
  'duplicate',
  'late',
])
export type IndexerReceiptReason = z.infer<typeof indexerReceiptReason>

export const indexerReceipt = z
  .object({
    sequence: z.number().int().nonnegative(),
    consensusTimestamp,
    postedAt: isoDate,
    postedBy: hederaAccountId,
    txId: hederaTxId,
    amount: z.string().regex(/^(0|[1-9][0-9]{0,18})$/),
    state: z.enum(['valid', 'invalid']),
    reason: indexerReceiptReason.nullable(),
    /** The usage.receipt as posted. Anyone can post one, so it is checked again before use. */
    message: z.record(z.string(), z.unknown()),
  })
  .refine((r) => (r.state === 'valid') === (r.reason === null), {
    message: 'A receipt has a reason exactly when it is invalid',
    path: ['reason'],
  })
export type IndexerReceipt = z.infer<typeof indexerReceipt>

export const indexerReceiptList = z.object({ receipts: z.array(indexerReceipt), ...listMeta })
export type IndexerReceiptList = z.infer<typeof indexerReceiptList>

// ---------------------------------------------------------------------------------------------
// Mapping

/** The unit an amount is written in. */
export type Unit = { decimals: number; symbol: string }

/** `grantId` is the indexer's; the Mirror Node fallback has none (the page maps the payer). */
export type IndexedPayment = MatchedPayment & { unit: Unit; grantId?: string | null }
export type IndexedReceipt = Receipt & { problem: IndexerReceiptReason | null; unit: Unit | null }

/**
 * The indexer's `settled` means the receipt may still come, inside the window or, for a payment
 * the indexer cannot yet call unmatched, just after it. Either way the page shows it as awaiting.
 */
const STATES: Record<IndexerPayment['status'], PaymentState> = {
  settled: 'awaiting',
  matched: 'matched',
  unmatched: 'unmatched',
}

export function toPayment(p: IndexerPayment): IndexedPayment {
  return {
    txId: p.txId,
    consensusTimestamp: p.consensusTimestamp,
    consensusAt: consensusToMs(p.consensusTimestamp),
    payer: p.payer,
    payee: p.payee,
    amount: p.amount.value,
    unit: { decimals: p.amount.decimals, symbol: p.amount.symbol },
    state: STATES[p.status],
    receipt: p.status === 'matched' ? (p.receipt?.sequence ?? null) : null,
    grantId: p.grantId ?? null,
  }
}

/**
 * The receipt with the indexer's verdict, or null when its message is not a usage.receipt this
 * page can show (the indexer checks the same schema, so this does not happen in practice).
 * `unit` is the paid amount's unit when the receipt names a payment in the list.
 */
export function toReceipt(
  r: IndexerReceipt,
  units: ReadonlyMap<string, Unit>,
): IndexedReceipt | null {
  const body = usageReceipt.safeParse(r.message)
  if (!body.success) return null
  return {
    sequence: r.sequence,
    consensusAt: consensusToMs(r.consensusTimestamp),
    postedBy: r.postedBy,
    body: body.data,
    problem: r.reason,
    unit: units.get(r.txId) ?? null,
  }
}

export function fromIndexer(
  paymentList: IndexerPaymentList,
  receiptList: IndexerReceiptList,
): {
  payments: IndexedPayment[]
  receipts: IndexedReceipt[]
  ignored: number
  receiptTopic: string
  windowMs: number
  /** The older of the two lists' times: both are complete up to it. */
  indexedAt: string | null
} {
  const payments = paymentList.payments.map(toPayment)
  const units = new Map(payments.map((p) => [p.txId, p.unit]))
  const receipts: IndexedReceipt[] = []
  for (const r of receiptList.receipts) {
    const receipt = toReceipt(r, units)
    if (receipt) receipts.push(receipt)
  }
  const times = [paymentList.indexedAt, receiptList.indexedAt]
  const indexedAt = times.includes(null)
    ? null
    : (times as string[]).reduce((a, b) => (Date.parse(a) <= Date.parse(b) ? a : b))
  return {
    payments,
    receipts,
    ignored: receiptList.receipts.length - receipts.length,
    receiptTopic: paymentList.receiptTopic,
    windowMs: paymentList.receiptWindowSeconds * 1000,
    indexedAt,
  }
}
