import { ToolsError } from './errors.ts'
import { fetchWithTimeout, type HttpOptions, RequestFailedError } from './http.ts'
import type { NameStatus } from './names.ts'
import { amountPattern, isRecord } from './patterns.ts'
import { resolveProvider } from './provider.ts'
import type { CatalogModel } from './provider-policy.ts'
import { postToProvider, quoteFromResponse } from './quote.ts'
import type { ServingMarket } from './serving-decision.ts'
import { checkReason } from './treasury-policy.ts'

export const INDEXER_URL_ENV = 'PROBONO_INDEXER_URL'
export const DEFAULT_INDEXER_URL = 'https://probono-indexer.zlnck.dev'
export const COMPETITOR_TIMEOUT_MS = 5_000
const INDEXER_TIMEOUT_MS = 15_000
const INDEXER_PAGE = 1_000
const INDEXER_MAX_PAGES = 50
const HOUR_MS = 3_600_000
const CHAT_COMPLETIONS = '/chat/completions'

export type IndexedPlanLine = { provider: string; model: string; calls: number; unitPrice: bigint }

export type IndexedGrant = { grantId: string; live: boolean; plan: IndexedPlanLine[] }

export type IndexedReceipt = {
  state: 'valid' | 'invalid'
  postedAt: string
  message: { model: string; provider: string; grantId?: string; tokensOut?: number }
}

export type IndexedGrants = { grants: IndexedGrant[]; indexedAt: string }

export type IndexedReceipts = { receipts: IndexedReceipt[]; indexedAt: string }

export type ListedProvider = {
  name: string
  account: string | null
  status: NameStatus
  endpoint?: string
}

export type GatewayQuote = { amount: bigint; payTo: string }

export type MarketDeps = {
  grants(): Promise<IndexedGrants>
  receipts(): Promise<IndexedReceipts>
  providers(): Promise<ListedProvider[]>
  namesSource: string
  indexerUrl: string
  models(endpoint: string): Promise<string[]>
  quote(endpoint: string, model: string, maxTokens: number): Promise<GatewayQuote>
  own: { name?: string; account?: string }
  now(): number
}

export type ServingHint = { grantId: string; model: string; reason: string }

export type MarketOptions = {
  catalog: CatalogModel[]
  lookbackHours: number
  referenceTierTokens: number
  hints: ServingHint[]
}

export type Competitor = {
  provider: string
  account: string
  endpoint: string
  unitPrice: string
  readAt: string
}

export type ModelSnapshot = {
  model: string
  paid: number
  avgOut: number | null
  open: number
  planPrices: string[]
  competitors: Competitor[]
  hinted: number
  hints: { grantId: string; reason: string; calls: number }[]
}

export type SkipReason = 'not_active' | 'no_endpoint' | 'quote_invalid' | 'models_unreadable'

export type MarketSnapshot = {
  readAt: string
  lookbackHours: number
  referenceTierTokens: number
  sources: Record<
    'paid' | 'avgOut' | 'open' | 'planPrices' | 'competitors' | 'hinted',
    { source: string; indexedAt?: string; readAt: string }
  >
  models: ModelSnapshot[]
  unreachable: { provider: string; endpoint: string; detail: string }[]
  skipped: { provider: string; reason: SkipReason; detail: string }[]
}

function indexerFailed(detail: string, cause?: unknown): ToolsError {
  return new ToolsError('indexer_error', detail, { cause })
}

function safeCount(value: unknown, least: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= least
}

function planLine(value: unknown): IndexedPlanLine | null {
  if (!isRecord(value)) return null
  const { provider, model, calls, unitPrice } = value
  if (typeof provider !== 'string' || typeof model !== 'string' || !safeCount(calls, 1)) return null
  if (typeof unitPrice !== 'string' || !amountPattern.test(unitPrice)) return null
  return { provider, model, calls, unitPrice: BigInt(unitPrice) }
}

function grantOf(value: unknown): IndexedGrant | null {
  if (!isRecord(value) || typeof value.grantId !== 'string' || typeof value.live !== 'boolean') {
    return null
  }
  if (!Array.isArray(value.plan)) return null
  const plan = value.plan.map(planLine)
  if (plan.some((line) => line === null)) return null
  return { grantId: value.grantId, live: value.live, plan: plan as IndexedPlanLine[] }
}

function receiptOf(value: unknown): IndexedReceipt | null {
  if (!isRecord(value) || (value.state !== 'valid' && value.state !== 'invalid')) return null
  if (typeof value.postedAt !== 'string' || Number.isNaN(Date.parse(value.postedAt))) return null
  const message = value.message
  if (!isRecord(message)) return null
  const { model, provider, grantId, tokensOut } = message
  if (typeof model !== 'string' || typeof provider !== 'string') return null
  return {
    state: value.state,
    postedAt: value.postedAt,
    message: {
      model,
      provider,
      ...(typeof grantId === 'string' ? { grantId } : {}),
      ...(safeCount(tokensOut, 0) ? { tokensOut } : {}),
    },
  }
}

export type IndexerClient = {
  url: string
  grants(): Promise<IndexedGrants>
  receipts(): Promise<IndexedReceipts>
}

export function indexerClient(url: string, options: HttpOptions = {}): IndexerClient {
  const base = url.replace(/\/+$/, '')
  async function page(path: string): Promise<Record<string, unknown>> {
    let response: Response
    try {
      response = await fetchWithTimeout(
        `${base}${path}`,
        { headers: { accept: 'application/json' } },
        options,
        INDEXER_TIMEOUT_MS,
      )
    } catch (error) {
      if (error instanceof RequestFailedError) throw indexerFailed(error.message, error)
      throw error
    }
    if (!response.ok) {
      await response.body?.cancel()
      throw indexerFailed(`the indexer answered HTTP ${response.status} for ${base}${path}`)
    }
    let body: unknown
    try {
      body = await response.json()
    } catch (error) {
      throw indexerFailed(`the indexer answered ${base}${path} without JSON`, error)
    }
    if (!isRecord(body))
      throw indexerFailed(`the indexer answered ${base}${path} without an object`)
    return body
  }
  async function all<T>(
    first: string,
    key: string,
    parse: (value: unknown) => T | null,
  ): Promise<{ items: T[]; indexedAt: string }> {
    const items: T[] = []
    let path: string | null = first
    let indexedAt = ''
    for (let count = 0; path !== null && count < INDEXER_MAX_PAGES; count += 1) {
      const body = await page(path)
      const list = body[key]
      if (!Array.isArray(list)) throw indexerFailed(`the indexer's ${first} has no ${key} list`)
      if (count === 0) indexedAt = typeof body.indexedAt === 'string' ? body.indexedAt : ''
      for (const value of list) {
        const item = parse(value)
        if (item !== null) items.push(item)
      }
      path = typeof body.next === 'string' && body.next.startsWith('/') ? body.next : null
    }
    return { items, indexedAt }
  }
  return {
    url: base,
    async grants() {
      const { items, indexedAt } = await all(`/grants?limit=${INDEXER_PAGE}`, 'grants', grantOf)
      return { grants: items, indexedAt }
    },
    async receipts() {
      const { items, indexedAt } = await all(
        `/receipts?limit=${INDEXER_PAGE}`,
        'receipts',
        receiptOf,
      )
      return { receipts: items, indexedAt }
    },
  }
}

export function modelsUrlOf(endpoint: string): string {
  if (endpoint.endsWith(CHAT_COMPLETIONS)) {
    return `${endpoint.slice(0, -CHAT_COMPLETIONS.length)}/models`
  }
  return new URL('/v1/models', endpoint).toString()
}

export async function gatewayModels(
  endpoint: string,
  options: HttpOptions = {},
): Promise<string[]> {
  let response: Response
  try {
    response = await fetchWithTimeout(
      modelsUrlOf(endpoint),
      { headers: { accept: 'application/json' } },
      options,
      options.timeoutMs ?? COMPETITOR_TIMEOUT_MS,
    )
  } catch (error) {
    if (error instanceof RequestFailedError) {
      throw new ToolsError('provider_unreachable', error.message, { cause: error })
    }
    throw error
  }
  if (!response.ok) {
    await response.body?.cancel()
    throw new ToolsError('provider_error', `GET /v1/models answered HTTP ${response.status}`)
  }
  let body: unknown
  try {
    body = await response.json()
  } catch (error) {
    throw new ToolsError('provider_error', 'GET /v1/models answered without JSON', {
      cause: error,
    })
  }
  const data = isRecord(body) && Array.isArray(body.data) ? body.data : []
  return data
    .map((entry) => (isRecord(entry) && typeof entry.id === 'string' ? entry.id : null))
    .filter((id): id is string => id !== null)
}

export async function gatewayQuote(
  endpoint: string,
  model: string,
  maxTokens: number,
  options: HttpOptions = {},
): Promise<GatewayQuote> {
  const url = resolveProvider(endpoint)
  const body = JSON.stringify({
    model,
    max_tokens: maxTokens,
    messages: [{ role: 'user', content: 'price' }],
  })
  const response = await postToProvider(
    url,
    body,
    {},
    {
      ...options,
      timeoutMs: options.timeoutMs ?? COMPETITOR_TIMEOUT_MS,
    },
  )
  await response.body?.cancel()
  const quote = quoteFromResponse(url, response)
  return { amount: quote.amount, payTo: quote.payTo }
}

function checkHints(hints: ServingHint[], catalog: CatalogModel[], grants: IndexedGrant[]) {
  const unique: ServingHint[] = []
  for (const hint of hints) {
    const problem = checkReason(hint.reason.trim())
    if (problem !== null) {
      throw new ToolsError('request_invalid', `the hint for ${hint.grantId}: ${problem}`)
    }
    if (!catalog.some((model) => model.tag === hint.model)) {
      throw new ToolsError(
        'request_invalid',
        `${hint.model} is not a catalog model the policy allows`,
      )
    }
    const grant = grants.find((candidate) => candidate.grantId === hint.grantId)
    if (!grant?.live) {
      throw new ToolsError('request_invalid', `${hint.grantId} is not a live grant on the indexer`)
    }
    const seen = unique.some(
      (earlier) => earlier.grantId === hint.grantId && earlier.model === hint.model,
    )
    if (!seen) unique.push({ ...hint, reason: hint.reason.trim() })
  }
  return unique
}

function paidFor(receipts: IndexedReceipt[], grantId: string, line: IndexedPlanLine): number {
  return receipts.filter(
    (receipt) =>
      receipt.state === 'valid' &&
      receipt.message.grantId === grantId &&
      receipt.message.provider === line.provider &&
      receipt.message.model === line.model,
  ).length
}

function openOf(
  grant: IndexedGrant,
  receipts: IndexedReceipt[],
  keep: (model: string) => boolean,
): number {
  return grant.plan
    .filter((line) => keep(line.model))
    .reduce(
      (total, line) => total + Math.max(line.calls - paidFor(receipts, grant.grantId, line), 0),
      0,
    )
}

type CompetitorReads = {
  competitors: Map<string, Competitor[]>
  unreachable: MarketSnapshot['unreachable']
  skipped: MarketSnapshot['skipped']
}

function errorDetail(error: unknown): string {
  return error instanceof ToolsError ? `${error.reason}: ${error.detail}` : String(error)
}

function isUnreachable(error: unknown): error is ToolsError {
  return error instanceof ToolsError && error.reason === 'provider_unreachable'
}

async function readCompetitor(
  provider: ListedProvider,
  tags: string[],
  options: MarketOptions,
  deps: MarketDeps,
  reads: CompetitorReads,
): Promise<void> {
  const { name } = provider
  if (provider.status !== 'active') {
    reads.skipped.push({
      provider: name,
      reason: 'not_active',
      detail: `status ${provider.status}`,
    })
    return
  }
  if (!provider.endpoint || !provider.account) {
    reads.skipped.push({ provider: name, reason: 'no_endpoint', detail: 'no endpoint or account' })
    return
  }
  const { endpoint, account } = provider
  let served: string[]
  try {
    served = await deps.models(endpoint)
  } catch (error) {
    if (isUnreachable(error)) {
      reads.unreachable.push({ provider: name, endpoint, detail: error.detail })
    } else {
      reads.skipped.push({
        provider: name,
        reason: 'models_unreadable',
        detail: errorDetail(error),
      })
    }
    return
  }
  for (const tag of tags.filter((candidate) => served.includes(candidate))) {
    let quote: GatewayQuote
    try {
      quote = await deps.quote(endpoint, tag, options.referenceTierTokens)
    } catch (error) {
      if (isUnreachable(error)) {
        reads.unreachable.push({ provider: name, endpoint, detail: error.detail })
        return
      }
      reads.skipped.push({ provider: name, reason: 'quote_invalid', detail: errorDetail(error) })
      continue
    }
    if (quote.payTo !== account) {
      reads.skipped.push({
        provider: name,
        reason: 'quote_invalid',
        detail: `${tag} is quoted for payment to ${quote.payTo}, but the name resolves to ${account}`,
      })
      continue
    }
    const list = reads.competitors.get(tag) ?? []
    list.push({
      provider: name,
      account,
      endpoint,
      unitPrice: quote.amount.toString(),
      readAt: new Date(deps.now()).toISOString(),
    })
    reads.competitors.set(tag, list)
  }
}

function isOwn(provider: ListedProvider, own: MarketDeps['own']): boolean {
  return (
    (own.name !== undefined && provider.name === own.name) ||
    (own.account !== undefined && provider.account === own.account)
  )
}

function byPrice(first: Competitor, second: Competitor): number {
  const a = BigInt(first.unitPrice)
  const b = BigInt(second.unitPrice)
  if (a !== b) return a < b ? -1 : 1
  return first.provider < second.provider ? -1 : 1
}

function modelFigures(
  tag: string,
  live: IndexedGrant[],
  receipts: IndexedReceipt[],
  since: number,
  hints: ServingHint[],
  competitors: Competitor[],
): ModelSnapshot {
  const paidCalls = receipts.filter(
    (receipt) =>
      receipt.state === 'valid' &&
      receipt.message.model === tag &&
      Date.parse(receipt.postedAt) >= since,
  )
  const counted = paidCalls
    .map((receipt) => receipt.message.tokensOut)
    .filter((tokens): tokens is number => tokens !== undefined)
  const sum = counted.reduce((total, tokens) => total + tokens, 0)
  const modelHints = hints
    .filter((hint) => hint.model === tag)
    .map((hint) => {
      const grant = live.find((candidate) => candidate.grantId === hint.grantId) as IndexedGrant
      return {
        grantId: hint.grantId,
        reason: hint.reason,
        calls: openOf(grant, receipts, (model) => model !== tag),
      }
    })
  return {
    model: tag,
    paid: paidCalls.length,
    avgOut: counted.length > 0 ? Math.ceil(sum / counted.length) : null,
    open: live.reduce((total, grant) => total + openOf(grant, receipts, (m) => m === tag), 0),
    planPrices: live.flatMap((grant) =>
      grant.plan.filter((line) => line.model === tag).map((line) => line.unitPrice.toString()),
    ),
    competitors: [...competitors].sort(byPrice),
    hinted: modelHints.reduce((total, hint) => total + hint.calls, 0),
    hints: modelHints,
  }
}

export async function marketSnapshot(
  options: MarketOptions,
  deps: MarketDeps,
): Promise<MarketSnapshot> {
  const readAt = new Date(deps.now()).toISOString()
  const [grantPages, receiptPages] = await Promise.all([deps.grants(), deps.receipts()])
  const live = grantPages.grants.filter((grant) => grant.live)
  const hints = checkHints(options.hints, options.catalog, grantPages.grants)
  const tags = options.catalog.map((model) => model.tag)
  const reads: CompetitorReads = { competitors: new Map(), unreachable: [], skipped: [] }
  const others = (await deps.providers()).filter((provider) => !isOwn(provider, deps.own))
  await Promise.all(others.map((provider) => readCompetitor(provider, tags, options, deps, reads)))
  const since = deps.now() - options.lookbackHours * HOUR_MS
  const models = tags.map((tag) =>
    modelFigures(tag, live, receiptPages.receipts, since, hints, reads.competitors.get(tag) ?? []),
  )
  const indexer = deps.indexerUrl
  return {
    readAt,
    lookbackHours: options.lookbackHours,
    referenceTierTokens: options.referenceTierTokens,
    sources: {
      paid: { source: `${indexer}/receipts`, indexedAt: receiptPages.indexedAt, readAt },
      avgOut: { source: `${indexer}/receipts`, indexedAt: receiptPages.indexedAt, readAt },
      open: { source: `${indexer}/grants and /receipts`, indexedAt: grantPages.indexedAt, readAt },
      planPrices: { source: `${indexer}/grants`, indexedAt: grantPages.indexedAt, readAt },
      competitors: {
        source: `provider names from ${deps.namesSource}; each gateway's GET /v1/models and its 402`,
        readAt,
      },
      hinted: { source: 'propose_serving hints', readAt },
    },
    models,
    unreachable: reads.unreachable,
    skipped: reads.skipped,
  }
}

export function servingMarketOf(snapshot: MarketSnapshot): ServingMarket {
  return {
    models: snapshot.models.map((entry) => ({
      model: entry.model,
      paid: entry.paid,
      avgOut: entry.avgOut,
      open: entry.open,
      planPrices: entry.planPrices.map(BigInt),
      competitors: entry.competitors.map((competitor) => BigInt(competitor.unitPrice)),
      hinted: entry.hinted,
    })),
  }
}
