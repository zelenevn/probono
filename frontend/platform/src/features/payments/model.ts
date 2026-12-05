import { z } from 'zod'

/**
 * Payments to approved providers and their usage receipts, as pure functions over Mirror Node
 * records. No fetching here: source.ts reads the records, this file decides what they mean.
 */

/** How long a settled payment may wait for its receipt before it counts as unmatched. */
export const RECEIPT_WINDOW_MS = 10 * 60 * 1000

const ACCOUNT = /^0\.0\.[1-9]\d*$/
export const isAccountId = (value: string) => ACCOUNT.test(value)

// ---------------------------------------------------------------------------------------------
// Mirror Node records (only the fields this page reads)

const tokenTransfer = z.object({
  token_id: z.string(),
  account: z.string(),
  amount: z.union([z.number().int(), z.string().regex(/^-?\d+$/)]),
})

export const mirrorTransaction = z.object({
  transaction_id: z.string(),
  consensus_timestamp: z.string().regex(/^\d+\.\d{1,9}$/),
  result: z.string(),
  token_transfers: z.array(tokenTransfer).nullish(),
  /** The transaction memo, base64. Refunds carry `probono:return:<kind>:<grantId>`. */
  memo_base64: z.string().nullish(),
})
export type MirrorTransaction = z.infer<typeof mirrorTransaction>

export const mirrorTransactions = z.object({ transactions: z.array(mirrorTransaction) })

export const mirrorTopicMessage = z.object({
  sequence_number: z.number().int().nonnegative(),
  consensus_timestamp: z.string().regex(/^\d+\.\d{1,9}$/),
  payer_account_id: z.string().nullish(),
  message: z.string(),
  chunk_info: z.object({ number: z.number(), total: z.number() }).nullish(),
})
export type MirrorTopicMessage = z.infer<typeof mirrorTopicMessage>

export const mirrorTopicMessages = z.object({ messages: z.array(mirrorTopicMessage) })

/** "1796388478.424706057" → epoch milliseconds. */
export function consensusToMs(timestamp: string): number {
  const [sec = '0', nanos = '0'] = timestamp.split('.')
  return Number(sec) * 1000 + Math.floor(Number(nanos.padEnd(9, '0')) / 1e6)
}

// ---------------------------------------------------------------------------------------------
// Payments

export type Payment = {
  /** Mirror Node form, 0.0.x-sss-nnnnnnnnn. Rows are keyed by it. */
  txId: string
  consensusTimestamp: string
  consensusAt: number
  /** The account debited in the token, or null if the transfer shows none. */
  payer: string | null
  /** The provider account credited. */
  payee: string
  /** Smallest token unit. */
  amount: bigint
}

/**
 * USDC payments to provider accounts: SUCCESS transactions whose `tokenId` transfers credit one of
 * `payees`. HBAR-only transfers are ignored. The same transaction can be listed under several
 * accounts (providers may share one), so rows are deduplicated by transaction ID. Newest first.
 */
export function extractPayments(
  transactions: MirrorTransaction[],
  payees: ReadonlySet<string>,
  tokenId: string,
): Payment[] {
  const byTx = new Map<string, Payment>()
  for (const tx of transactions) {
    if (tx.result !== 'SUCCESS' || byTx.has(tx.transaction_id)) continue
    const moves = (tx.token_transfers ?? [])
      .filter((t) => t.token_id === tokenId)
      .map((t) => ({ account: t.account, amount: BigInt(t.amount) }))
    const credit = moves.find((m) => m.amount > 0n && payees.has(m.account))
    if (!credit) continue
    // The largest debit in the same token is the payer.
    const debit = moves
      .filter((m) => m.amount < 0n)
      .sort((a, b) => (a.amount < b.amount ? -1 : a.amount > b.amount ? 1 : 0))[0]
    byTx.set(tx.transaction_id, {
      txId: tx.transaction_id,
      consensusTimestamp: tx.consensus_timestamp,
      consensusAt: consensusToMs(tx.consensus_timestamp),
      payer: debit?.account ?? null,
      payee: credit.account,
      amount: credit.amount,
    })
  }
  return [...byTx.values()].sort((a, b) => b.consensusAt - a.consensusAt)
}

// ---------------------------------------------------------------------------------------------
// Receipts (packages/shared/schemas/messages/usage.receipt.json)

const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
const hash = z.string().regex(/^[0-9a-f]{64}$/)

export const usageReceipt = z.strictObject({
  v: z.literal(1),
  type: z.literal('usage.receipt'),
  grantId: z
    .string()
    .regex(/^[a-z0-9-]{4,40}$/)
    .optional(),
  provider: z
    .string()
    .max(80)
    .regex(/^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+eth$/),
  txId: z.string().regex(/^0\.0\.[1-9][0-9]*-[0-9]{1,19}-[0-9]{9}$/),
  model: z.string().min(1).max(64),
  modelHash: hash,
  seed: count,
  tokensIn: count,
  tokensOut: count,
  amount: z.string().regex(/^(0|[1-9][0-9]{0,18})$/),
  reqHash: hash,
  resHash: hash,
})
export type UsageReceipt = z.infer<typeof usageReceipt>

export type Receipt = {
  sequence: number
  consensusAt: number
  /** Hedera account that paid to post the message. Anyone can post. */
  postedBy: string | null
  body: UsageReceipt
}

const utf8 = new TextDecoder('utf-8', { fatal: true })

/** base64 → UTF-8 → JSON → usage.receipt, or null for anything else. Never throws. */
export function decodeReceipt(message: MirrorTopicMessage): Receipt | null {
  if (message.chunk_info && message.chunk_info.total > 1) return null
  try {
    const bytes = Uint8Array.from(atob(message.message), (c) => c.charCodeAt(0))
    const parsed = usageReceipt.safeParse(JSON.parse(utf8.decode(bytes)))
    if (!parsed.success) return null
    return {
      sequence: message.sequence_number,
      consensusAt: consensusToMs(message.consensus_timestamp),
      postedBy: message.payer_account_id ?? null,
      body: parsed.data,
    }
  } catch {
    return null
  }
}

/** Valid receipts, newest first, and how many messages on the topic were not one. */
export function decodeReceipts(messages: MirrorTopicMessage[]): {
  receipts: Receipt[]
  ignored: number
} {
  const receipts: Receipt[] = []
  for (const message of messages) {
    const receipt = decodeReceipt(message)
    if (receipt) receipts.push(receipt)
  }
  receipts.sort((a, b) => b.sequence - a.sequence)
  return { receipts, ignored: messages.length - receipts.length }
}

// ---------------------------------------------------------------------------------------------
// Matching

export type PaymentState = 'matched' | 'awaiting' | 'unmatched'

export type MatchedPayment = Payment & {
  state: PaymentState
  /** Sequence number of the matching receipt. */
  receipt: number | null
}

/** Why a well-formed receipt does not count. */
export type ReceiptProblem =
  | 'no-payment' // names no settled payment to a provider
  | 'wrong-provider' // the named provider's hedera.account is not the credited account
  | 'wrong-amount' // the amount differs from the amount credited
  | 'duplicate' // an earlier receipt already matched the transaction

export type CheckedReceipt = Receipt & { problem: ReceiptProblem | null }

/**
 * Receipt state per payment:
 * - matched: one valid receipt names the transaction, from a provider whose ENS hedera.account is
 *   the credited account, for the same amount;
 * - awaiting: no valid receipt yet, settled less than `windowMs` ago;
 * - unmatched: no valid receipt after the window.
 * Receipts are checked in topic order. The first valid one for a transaction matches it; a later
 * one for the same transaction is a duplicate. Receipts that fail a check claim nothing, so a
 * stranger posting a bad receipt first cannot block the provider's own.
 *
 * `providerAccounts` maps each provider's ENS name to its current hedera.account.
 */
export function matchReceipts({
  payments,
  receipts,
  providerAccounts,
  now,
  windowMs = RECEIPT_WINDOW_MS,
}: {
  payments: Payment[]
  receipts: Receipt[]
  providerAccounts: ReadonlyMap<string, string>
  now: number
  windowMs?: number
}): { payments: MatchedPayment[]; receipts: CheckedReceipt[] } {
  const paymentByTx = new Map(payments.map((p) => [p.txId, p]))
  const matchedBy = new Map<string, number>()
  const problems = new Map<Receipt, ReceiptProblem | null>()

  for (const r of [...receipts].sort((a, b) => a.sequence - b.sequence)) {
    const payment = paymentByTx.get(r.body.txId)
    let problem: ReceiptProblem | null = null
    if (!payment) problem = 'no-payment'
    else if (providerAccounts.get(r.body.provider.toLowerCase()) !== payment.payee)
      problem = 'wrong-provider'
    else if (BigInt(r.body.amount) !== payment.amount) problem = 'wrong-amount'
    else if (matchedBy.has(payment.txId)) problem = 'duplicate'
    else matchedBy.set(payment.txId, r.sequence)
    problems.set(r, problem)
  }

  return {
    payments: payments.map((p) => {
      const receipt = matchedBy.get(p.txId) ?? null
      const state: PaymentState =
        receipt !== null ? 'matched' : now - p.consensusAt < windowMs ? 'awaiting' : 'unmatched'
      return { ...p, state, receipt }
    }),
    receipts: receipts.map((r) => ({ ...r, problem: problems.get(r) ?? null })),
  }
}
