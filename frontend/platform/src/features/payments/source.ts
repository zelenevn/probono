import type { QueryClient } from '@tanstack/react-query'
import type { ProviderDirectory } from '../../integrations/ens'
import { get } from '../../integrations/indexer'
import { probono } from '../../integrations/probono'
import { providersQuery } from '../providers/queries'
import {
  fromIndexer,
  type IndexerReceiptReason,
  indexerPaymentList,
  indexerReceiptList,
  type Unit,
} from './indexer'
import { fetchMirrorPage } from './mirror-source'
import { isAccountId, type MatchedPayment, type Receipt, type ReceiptProblem } from './model'

/**
 * The only module the payments page reads data through.
 *
 * It reads the Probono indexer (T09), which matches payments out of the escrow to their receipts.
 * When the indexer cannot be read, answers with an error or fails the schema check, it falls back
 * to the Mirror Node and matches in the browser (mirror-source.ts). `source` says which one
 * answered. Payee accounts get their provider names from the ENS directory either way.
 */

/** Why a receipt does not count: the indexer's reason, or the browser's own when it fell back. */
export type ReceiptCheck = IndexerReceiptReason | ReceiptProblem

/** `grantId` comes from the indexer only; the page maps a payer to its grant otherwise. */
export type PagePayment = MatchedPayment & { unit: Unit; grantId?: string | null }
/** `unit` is null when the paid amount's unit is not known (the receipt names no listed payment). */
export type PageReceipt = Receipt & { problem: ReceiptCheck | null; unit: Unit | null }

export type PaymentsSource =
  | {
      kind: 'indexer'
      /** Everything the Mirror Node showed at this time is in the lists; null while starting. */
      indexedAt: string | null
    }
  | { kind: 'mirror'; indexerError: string }

export type PaymentsPage = {
  payments: PagePayment[]
  receipts: PageReceipt[]
  /** Receipts that are not a valid usage.receipt (the Mirror Node counts every other message). */
  ignored: number
  /** Provider ENS names per Hedera account, active providers first. */
  namesByAccount: Record<string, { name: string; delisted: boolean }[]>
  /** Mirror Node: the provider accounts whose payments were read. Indexer: the accounts paid. */
  accounts: string[]
  receiptTopic: string
  /** The default unit, for receipts whose payment is not listed. */
  token: { id: string; decimals: number; symbol: string }
  windowMs: number
  source: PaymentsSource
}

/** How long the indexer has to answer before the page reads the Mirror Node instead. */
export const INDEXER_TIMEOUT_MS = 4_000
const LIMIT = 100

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

export type ProviderNames = {
  namesByAccount: PaymentsPage['namesByAccount']
  /** Each provider's ENS name, lowercased, to its hedera.account. */
  providerAccounts: Map<string, string>
}

export function providerNames({ providers }: ProviderDirectory): ProviderNames {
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
  return { namesByAccount, providerAccounts }
}

/** Payments and receipts from the indexer. Throws on a network error, an error status, a
 * schema mismatch or no answer within INDEXER_TIMEOUT_MS. */
export async function fetchIndexerPage(signal?: AbortSignal): Promise<PaymentsPage> {
  const timeout = AbortSignal.timeout(INDEXER_TIMEOUT_MS)
  const both = signal ? AbortSignal.any([signal, timeout]) : timeout
  const [paymentList, receiptList] = await Promise.all([
    get(`/payments?limit=${LIMIT}`, indexerPaymentList, both),
    get(`/receipts?limit=${LIMIT}`, indexerReceiptList, both),
  ])
  const page = fromIndexer(paymentList, receiptList)
  const first = page.payments[0]
  const token = first
    ? { id: paymentList.payments[0]?.asset ?? probono.usdc.tokenId, ...first.unit }
    : { id: probono.usdc.tokenId, decimals: probono.usdc.decimals, symbol: 'USDC' }
  return {
    payments: page.payments,
    receipts: page.receipts,
    ignored: page.ignored,
    // Filled in from ENS by fetchPaymentsPage. Every payment is shown, also to an account no
    // provider name holds: the indexer reads the escrow's payments, not the providers' accounts.
    namesByAccount: {},
    accounts: [...new Set(page.payments.map((p) => p.payee))].sort(),
    receiptTopic: page.receiptTopic,
    token,
    windowMs: page.windowMs,
    source: { kind: 'indexer', indexedAt: page.indexedAt },
  }
}

export async function fetchPaymentsPage(
  client: QueryClient,
  signal?: AbortSignal,
): Promise<PaymentsPage> {
  const names = directory(client).then(providerNames)
  // Read below in either branch; this keeps an early ENS failure from being reported unhandled.
  names.catch(() => undefined)

  let indexerError: string
  try {
    const page = await fetchIndexerPage(signal)
    // Names are a nicety on indexer data: without ENS the page still shows the bare accounts.
    page.namesByAccount = await names.then(
      (n) => n.namesByAccount,
      () => ({}),
    )
    return page
  } catch (err) {
    if (signal?.aborted) throw err
    indexerError = err instanceof Error ? err.message : String(err)
  }
  return fetchMirrorPage(await names, indexerError, signal)
}
