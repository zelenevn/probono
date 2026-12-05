import { MirrorNodeError, type TopicMessage } from '@probono/shared'
import { grantIdPattern } from './grant-id.ts'
import type { GrantLedger, GrantStateName } from './grant-state.ts'
import type { GrantRecord } from './registry.ts'

export const DEFAULT_PAGE_SIZE = 20
export const MAX_PAGE_SIZE = 50
const PARALLEL_READS = 4

export type PageQuery = { limit: number; after: string | null }

export type GrantSummary =
  | { grantId: string; account: string; state: GrantStateName; spendingAllowed: boolean }
  | { grantId: string; account: string; error: 'mirror_unavailable' }

export type GrantPage = { grants: GrantSummary[]; next: string | null }

export type GrantListDeps = {
  records: () => GrantRecord[] | Promise<GrantRecord[]>
  readFeed: () => Promise<TopicMessage[]>
  ledgerOf: (record: GrantRecord, feed: TopicMessage[]) => Promise<GrantLedger>
}

export class GrantListQueryError extends Error {
  override name = 'GrantListQueryError'
}

const wholeNumber = /^[1-9][0-9]*$/

export function parsePageQuery(params: URLSearchParams): PageQuery {
  const limitText = params.get('limit')
  const after = params.get('after')
  const limit = limitText === null ? DEFAULT_PAGE_SIZE : Number(limitText)
  if (limitText !== null && (!wholeNumber.test(limitText) || limit > MAX_PAGE_SIZE)) {
    throw new GrantListQueryError(`limit must be a whole number from 1 to ${MAX_PAGE_SIZE}`)
  }
  if (after !== null && !grantIdPattern.test(after)) {
    throw new GrantListQueryError('after must be a grant ID from the previous page')
  }
  return { limit, after }
}

function startAfter(records: GrantRecord[], after: string | null): number {
  if (after === null) return 0
  const index = records.findIndex((record) => record.grantId === after)
  if (index === -1) throw new GrantListQueryError(`no grant ${after} in the registry`)
  return index + 1
}

function pageOf(records: GrantRecord[], query: PageQuery) {
  const start = startAfter(records, query.after)
  const page = records.slice(start, start + query.limit)
  const more = start + page.length < records.length
  return { page, next: more ? (page.at(-1)?.grantId ?? null) : null }
}

function unavailable(record: GrantRecord): GrantSummary {
  return { grantId: record.grantId, account: record.accountId, error: 'mirror_unavailable' }
}

async function summarize(
  record: GrantRecord,
  feed: TopicMessage[],
  deps: GrantListDeps,
): Promise<GrantSummary> {
  try {
    const ledger = await deps.ledgerOf(record, feed)
    return {
      grantId: record.grantId,
      account: record.accountId,
      state: ledger.state,
      spendingAllowed: ledger.spendingAllowed,
    }
  } catch (error) {
    if (error instanceof MirrorNodeError) return unavailable(record)
    throw error
  }
}

async function inBatches<T, R>(
  items: T[],
  size: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = []
  for (let start = 0; start < items.length; start += size) {
    results.push(...(await Promise.all(items.slice(start, start + size).map(run))))
  }
  return results
}

export async function listGrants(query: PageQuery, deps: GrantListDeps): Promise<GrantPage> {
  const { page, next } = pageOf(await deps.records(), query)
  let feed: TopicMessage[]
  try {
    feed = await deps.readFeed()
  } catch (error) {
    if (error instanceof MirrorNodeError) return { grants: page.map(unavailable), next }
    throw error
  }
  const grants = await inBatches(page, PARALLEL_READS, (record) => summarize(record, feed, deps))
  return { grants, next }
}

export const LIST_CACHE_MS = 10_000

type CachedPage = { at: number; page: Promise<GrantPage> }

export function cachedListing(
  list: (query: PageQuery) => Promise<GrantPage>,
  ttlMs: number,
  now: () => number,
): (query: PageQuery) => Promise<GrantPage> {
  const pages = new Map<string, CachedPage>()
  return (query) => {
    const at = now()
    for (const [key, entry] of pages) {
      if (at - entry.at >= ttlMs) pages.delete(key)
    }
    const key = `${query.limit}:${query.after ?? ''}`
    const kept = pages.get(key)
    if (kept) return kept.page
    const page = list(query)
    pages.set(key, { at, page })
    page.catch(() => {
      if (pages.get(key)?.page === page) pages.delete(key)
    })
    return page
  }
}
