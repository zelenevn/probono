import type { QueryClient } from '@tanstack/react-query'
import type { z } from 'zod'
import type { ProviderDirectory } from '../../integrations/ens'
import { probono } from '../../integrations/probono'
import { providersQuery } from '../providers/queries'
import {
  type CheckedReceipt,
  decodeReceipts,
  extractPayments,
  isAccountId,
  type MatchedPayment,
  matchReceipts,
  mirrorTopicMessages,
  mirrorTransactions,
  RECEIPT_WINDOW_MS,
} from './model'

/**
 * The only module the payments page reads data through.
 *
 * Today it reads the Hedera Mirror Node from the browser: USDC credits to every provider account
 * published in ENS, and the usage.receipt messages on the receipt-log topic. T16 swaps the body
 * of fetchPaymentsPage for the indexer and keeps the PaymentsPage shape, so the page does not
 * change.
 */

export type PaymentsPage = {
  payments: MatchedPayment[]
  receipts: CheckedReceipt[]
  /** Messages on the receipt topic that are not a valid usage.receipt. */
  ignored: number
  /** Provider ENS names per Hedera account, active providers first. */
  namesByAccount: Record<string, { name: string; delisted: boolean }[]>
  /** Provider accounts whose payments were read. */
  accounts: string[]
  receiptTopic: string
  token: { id: string; decimals: number; symbol: string }
  windowMs: number
}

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

/** The provider directory from ENS, shared with the Providers page and cached for a minute. */
export async function directory(client: QueryClient): Promise<ProviderDirectory> {
  try {
    return await client.fetchQuery(providersQuery)
  } catch (err) {
    // A failed ENS refresh must not blank a page that already knows the accounts.
    const cached = client.getQueryData(providersQuery.queryKey)
    if (cached) return cached
    throw err
  }
}

export async function fetchPaymentsPage(
  client: QueryClient,
  signal?: AbortSignal,
): Promise<PaymentsPage> {
  const { providers } = await directory(client)

  const providerAccounts = new Map<string, string>()
  const namesByAccount: PaymentsPage['namesByAccount'] = {}
  for (const p of providers) {
    if (!p.resolved || !p.hederaAccount || !isAccountId(p.hederaAccount)) continue
    providerAccounts.set(p.name.toLowerCase(), p.hederaAccount)
    namesByAccount[p.hederaAccount] ??= []
    namesByAccount[p.hederaAccount]?.push({ name: p.name, delisted: p.status === 'delisted' })
  }
  for (const names of Object.values(namesByAccount)) {
    names.sort((a, b) => Number(a.delisted) - Number(b.delisted) || a.name.localeCompare(b.name))
  }
  const accounts = Object.keys(namesByAccount).sort()
  const { tokenId, decimals } = probono.usdc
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
    ...matched,
    ignored,
    namesByAccount,
    accounts,
    receiptTopic: topic,
    token: { id: tokenId, decimals, symbol: 'USDC' },
    windowMs: RECEIPT_WINDOW_MS,
  }
}
