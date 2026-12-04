import {
  config,
  decodeMessage,
  entityIdPattern,
  MIRROR_NODE_TIMEOUT_MS,
  MirrorNodeError,
  type TopicMessage,
} from '@probono/shared'
import { isRecord } from './records.ts'

export type MirrorOptions = {
  baseUrl?: string
  fetch?: typeof fetch
  timeoutMs?: number
  maxPages?: number
}

export type TokenTransfer = { tokenId: string; account: string; amount: bigint }

export type LedgerTransaction = {
  transactionId: string
  consensusTimestamp: string
  result: string
  name: string
  memo: string
  entityId: string | null
  tokenTransfers: TokenTransfer[]
}

export type MirrorAccount = {
  accountId: string
  memo: string
  key: unknown
  createdTimestamp: string
  deleted: boolean
}

const DEFAULT_MAX_PAGES = 50

const PAGE_LIMIT = 100
const timestampPattern = /^[0-9]{1,19}\.[0-9]{9}$/
const mirrorTransactionIdPattern = /^0\.0\.[1-9][0-9]*-[0-9]{1,19}-[0-9]{9}$/
const integerSource = /^-?[0-9]+$/
const bigintFields = new Set(['amount', 'balance'])

type ReviverContext = { source?: string }

function parseWithExactIntegers(text: string): unknown {
  return JSON.parse(text, (key: string, value: unknown, context?: ReviverContext) => {
    if (bigintFields.has(key) && typeof value === 'number' && context?.source) {
      return integerSource.test(context.source) ? BigInt(context.source) : value
    }
    return value
  })
}

async function getJson(url: URL, options: MirrorOptions): Promise<unknown> {
  const { fetch: fetchImpl = fetch, timeoutMs = MIRROR_NODE_TIMEOUT_MS } = options
  const timeout = AbortSignal.timeout(timeoutMs)
  let response: Response
  try {
    response = await fetchImpl(url, { signal: timeout, headers: { accept: 'application/json' } })
  } catch (error) {
    const outcome = timeout.aborted ? `timed out after ${timeoutMs} ms` : `failed: ${String(error)}`
    throw new MirrorNodeError(`request to ${url} ${outcome}`, { cause: error })
  }
  if (!response.ok)
    throw new MirrorNodeError(`Mirror Node returned HTTP ${response.status} for ${url}`)
  let text: string
  try {
    text = await response.text()
    return parseWithExactIntegers(text)
  } catch (error) {
    throw new MirrorNodeError(`Mirror Node returned a body that is not JSON for ${url}`, {
      cause: error,
    })
  }
}

function baseUrl(options: MirrorOptions): URL {
  return new URL(options.baseUrl ?? config.mirrorNodeUrl)
}

function nextPage(next: string, first: URL): URL {
  const url = new URL(next, first)
  if (url.origin !== first.origin || url.pathname !== first.pathname) {
    throw new MirrorNodeError(`unexpected next link ${next}`)
  }
  return url
}

async function collectPages<T>(
  first: URL,
  listField: string,
  parseItem: (raw: unknown) => T,
  options: MirrorOptions,
): Promise<T[]> {
  const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES
  const items: T[] = []
  let url: URL | null = first
  for (let page = 0; url; page += 1) {
    if (page === maxPages) {
      throw new MirrorNodeError(`more than ${maxPages} pages for ${first}; refusing to read on`)
    }
    const body = await getJson(url, options)
    if (!isRecord(body) || !Array.isArray(body[listField])) {
      throw new MirrorNodeError(`response from ${url} has no ${listField} list`)
    }
    const links = body.links
    if (!isRecord(links) || !(links.next === null || typeof links.next === 'string')) {
      throw new MirrorNodeError(`response from ${url} has no links.next`)
    }
    items.push(...(body[listField] as unknown[]).map(parseItem))
    url = links.next === null ? null : nextPage(links.next, first)
  }
  return items
}

function requireString(record: Record<string, unknown>, field: string, pattern?: RegExp): string {
  const value = record[field]
  if (typeof value !== 'string' || (pattern && !pattern.test(value))) {
    throw new MirrorNodeError(`malformed ${field}: ${String(value)}`)
  }
  return value
}

function requireBigint(record: Record<string, unknown>, field: string): bigint {
  const value = record[field]
  if (typeof value !== 'bigint') throw new MirrorNodeError(`malformed ${field}: ${String(value)}`)
  return value
}

function parseTokenTransfer(raw: unknown): TokenTransfer {
  if (!isRecord(raw)) throw new MirrorNodeError('token transfer is not an object')
  return {
    tokenId: requireString(raw, 'token_id', entityIdPattern),
    account: requireString(raw, 'account', entityIdPattern),
    amount: requireBigint(raw, 'amount'),
  }
}

function decodeMemo(memoBase64: string): string {
  return Buffer.from(memoBase64, 'base64').toString('utf8')
}

function parseTransaction(raw: unknown): LedgerTransaction {
  if (!isRecord(raw)) throw new MirrorNodeError('transaction is not an object')
  const entityId = raw.entity_id
  if (!(entityId === null || (typeof entityId === 'string' && entityIdPattern.test(entityId)))) {
    throw new MirrorNodeError(`malformed entity_id: ${String(entityId)}`)
  }
  const tokenTransfers = raw.token_transfers
  if (!Array.isArray(tokenTransfers)) throw new MirrorNodeError('token_transfers is not a list')
  return {
    transactionId: requireString(raw, 'transaction_id', mirrorTransactionIdPattern),
    consensusTimestamp: requireString(raw, 'consensus_timestamp', timestampPattern),
    result: requireString(raw, 'result'),
    name: requireString(raw, 'name'),
    memo: decodeMemo(requireString(raw, 'memo_base64')),
    entityId,
    tokenTransfers: tokenTransfers.map(parseTokenTransfer),
  }
}

function checkAccountId(accountId: string): void {
  if (!entityIdPattern.test(accountId)) throw new RangeError(`not an account id: ${accountId}`)
}

function checkTimestamp(timestamp: string): void {
  if (!timestampPattern.test(timestamp))
    throw new RangeError(`not a consensus timestamp: ${timestamp}`)
}

async function listTransactions(
  accountId: string,
  fromTimestamp: string,
  transactionType: string | null,
  options: MirrorOptions,
): Promise<LedgerTransaction[]> {
  checkAccountId(accountId)
  checkTimestamp(fromTimestamp)
  const typeFilter = transactionType ? `&transactiontype=${transactionType}` : ''
  const query = `account.id=${accountId}${typeFilter}&order=asc&limit=${PAGE_LIMIT}&timestamp=gte:${fromTimestamp}`
  const first = new URL(`/api/v1/transactions?${query}`, baseUrl(options))
  return collectPages(first, 'transactions', parseTransaction, options)
}

export function fetchAccountTransactions(
  accountId: string,
  fromTimestamp: string,
  options: MirrorOptions = {},
): Promise<LedgerTransaction[]> {
  return listTransactions(accountId, fromTimestamp, null, options)
}

export function fetchAccountCreations(
  payerAccountId: string,
  fromTimestamp: string,
  options: MirrorOptions = {},
): Promise<LedgerTransaction[]> {
  return listTransactions(payerAccountId, fromTimestamp, 'CRYPTOCREATEACCOUNT', options)
}

export async function fetchAccount(
  accountId: string,
  options: MirrorOptions = {},
): Promise<MirrorAccount> {
  checkAccountId(accountId)
  const url = new URL(`/api/v1/accounts/${accountId}`, baseUrl(options))
  const body = await getJson(url, options)
  if (!isRecord(body)) throw new MirrorNodeError(`response from ${url} is not an object`)
  if (body.account !== accountId) {
    throw new MirrorNodeError(
      `asked for ${accountId}, Mirror Node answered ${String(body.account)}`,
    )
  }
  if (typeof body.deleted !== 'boolean') throw new MirrorNodeError('malformed deleted flag')
  return {
    accountId,
    memo: requireString(body, 'memo'),
    key: body.key ?? null,
    createdTimestamp: requireString(body, 'created_timestamp', timestampPattern),
    deleted: body.deleted,
  }
}

export async function fetchTokenBalance(
  accountId: string,
  tokenId: string,
  options: MirrorOptions = {},
): Promise<bigint> {
  checkAccountId(accountId)
  checkAccountId(tokenId)
  const url = new URL(`/api/v1/accounts/${accountId}/tokens?token.id=${tokenId}`, baseUrl(options))
  const body = await getJson(url, options)
  if (!isRecord(body) || !Array.isArray(body.tokens)) {
    throw new MirrorNodeError(`response from ${url} has no tokens list`)
  }
  const relations = body.tokens.map((raw: unknown) => {
    if (!isRecord(raw)) throw new MirrorNodeError('token relation is not an object')
    if (raw.token_id !== tokenId) {
      throw new MirrorNodeError(
        `asked for ${tokenId}, Mirror Node answered ${String(raw.token_id)}`,
      )
    }
    return requireBigint(raw, 'balance')
  })
  if (relations.length > 1) throw new MirrorNodeError(`more than one relation with ${tokenId}`)
  return relations[0] ?? 0n
}

type RawTopicEntry = {
  sequenceNumber: number
  consensusTimestamp: string
  payer: string
  bytes: Buffer
}

function parseTopicEntry(raw: unknown, topicId: string): RawTopicEntry {
  if (!isRecord(raw)) throw new MirrorNodeError('topic message is not an object')
  if (raw.topic_id !== topicId) {
    throw new MirrorNodeError(`asked for topic ${topicId}, got ${String(raw.topic_id)}`)
  }
  const sequenceNumber = raw.sequence_number
  if (typeof sequenceNumber !== 'number' || !Number.isSafeInteger(sequenceNumber)) {
    throw new MirrorNodeError(`malformed sequence_number: ${String(sequenceNumber)}`)
  }
  return {
    sequenceNumber,
    consensusTimestamp: requireString(raw, 'consensus_timestamp', timestampPattern),
    payer: requireString(raw, 'payer_account_id', entityIdPattern),
    bytes: Buffer.from(requireString(raw, 'message'), 'base64'),
  }
}

export async function fetchTopicMessagesSince(
  topicId: string,
  fromTimestamp: string,
  options: MirrorOptions = {},
): Promise<TopicMessage[]> {
  checkAccountId(topicId)
  checkTimestamp(fromTimestamp)
  const query = `timestamp=gte:${fromTimestamp}&order=asc&limit=${PAGE_LIMIT}`
  const first = new URL(`/api/v1/topics/${topicId}/messages?${query}`, baseUrl(options))
  const entries = await collectPages(
    first,
    'messages',
    (raw) => parseTopicEntry(raw, topicId),
    options,
  )
  return entries.flatMap(({ bytes, ...meta }) => {
    const decoded = decodeMessage(bytes)
    return decoded.ok ? [{ ...meta, message: decoded.message }] : []
  })
}
