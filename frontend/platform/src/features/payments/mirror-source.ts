import type { z } from 'zod'
import { probono } from '../../integrations/probono'
import {
  decodeReceipts,
  extractPayments,
  matchReceipts,
  mirrorTopicMessages,
  mirrorTransactions,
  RECEIPT_WINDOW_MS,
} from './model'
import type { PaymentsPage, ProviderNames } from './source'

/**
 * The fallback when the indexer cannot be read: payments and receipts straight from the Hedera
 * Mirror Node, matched in the browser. USDC credits to every provider account published in ENS,
 * and the usage.receipt messages on the shared receipt log.
 */

const TX_LIMIT = 50
const MESSAGE_LIMIT = 100

export async function mirror<T>(
  path: string,
  schema: z.ZodType<T>,
  signal?: AbortSignal,
): Promise<T> {
  const res = await fetch(`${probono.mirrorNodeUrl}${path}`, {
    signal,
    headers: { accept: 'application/json' },
  })
  if (!res.ok) throw new Error(`The Mirror Node answered ${res.status} for ${path.split('?')[0]}.`)
  return schema.parse(await res.json())
}

export async function fetchMirrorPage(
  { namesByAccount, providerAccounts }: ProviderNames,
  indexerError: string,
  signal?: AbortSignal,
): Promise<PaymentsPage> {
  const accounts = Object.keys(namesByAccount).sort()
  const { tokenId, decimals } = probono.usdc
  const token = { id: tokenId, decimals, symbol: 'USDC' }
  const unit = { decimals, symbol: token.symbol }
  const topic = probono.topics.receipts.id

  const [txLists, topicPage] = await Promise.all([
    Promise.all(
      accounts.map((account) =>
        mirror(
          `/api/v1/transactions?account.id=${account}&transactiontype=CRYPTOTRANSFER&order=desc&limit=${TX_LIMIT}`,
          mirrorTransactions,
          signal,
        ),
      ),
    ),
    mirror(
      `/api/v1/topics/${topic}/messages?order=desc&limit=${MESSAGE_LIMIT}`,
      mirrorTopicMessages,
      signal,
    ),
  ])

  const payments = extractPayments(
    txLists.flatMap((page) => page.transactions),
    new Set(accounts),
    tokenId,
  )
  const { receipts, ignored } = decodeReceipts(topicPage.messages)
  const matched = matchReceipts({ payments, receipts, providerAccounts, now: Date.now() })

  return {
    payments: matched.payments.map((p) => ({ ...p, unit })),
    receipts: matched.receipts.map((r) => ({ ...r, unit })),
    ignored,
    namesByAccount,
    accounts,
    receiptTopic: topic,
    token,
    windowMs: RECEIPT_WINDOW_MS,
    source: { kind: 'mirror', indexerError },
  }
}
