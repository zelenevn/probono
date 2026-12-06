import { probono } from '../platform/src/integrations/probono'

// The landing's grant cards, live: the newest grants from the indexer, with what each has
// raised read from the grant account's USDC transfers on the Mirror Node. The example cards in
// index.html stay when the indexer has no grant or cannot be read, so the section is never empty.

const PLATFORM = import.meta.env.VITE_PLATFORM_URL ?? 'http://localhost:5174'
const INDEXER = (import.meta.env.VITE_INDEXER_URL || 'https://probono-indexer.zlnck.dev').replace(
  /\/$/,
  '',
)
const MIRROR = probono.mirrorNodeUrl
const USDC = probono.usdc.tokenId
const SHOWN = 3

type Amount = { value: string; decimals: number; symbol: string }

/** The fields of the indexer's GET /grants this page reads. */
export type IndexedGrant = {
  grantId: string
  account: string
  lab: string
  title: string
  plan: { provider: string; model: string; calls: number }[]
  budget: Amount
  /** Epoch seconds. */
  fundBy: number
  spendBy: number
  request: { postedAt: string }
  result: unknown
  closed: unknown
}

/** The grant account's USDC: credits from donors, debits to providers or back to donors. */
export type Ledger = { raised: bigint; spent: bigint; refunded: bigint; donors: number }
export type CardState = 'open' | 'active' | 'closed' | 'expired'

/** The platform's rule (features/grants/derive.ts), from what the landing can read cheaply. */
export function cardState(g: IndexedGrant, raised: bigint, nowMs: number): CardState {
  const funded = raised >= BigInt(g.budget.value)
  if (g.result != null || g.closed != null) return 'closed'
  if (funded) return nowMs > g.spendBy * 1000 ? 'closed' : 'active'
  return nowMs > g.fundBy * 1000 ? 'expired' : 'open'
}

/**
 * Only grants posted under a lab name. The platform also checks the name's account in ENS; the
 * indexer lists every request on the feed, test requests from other names included.
 */
export const isLabGrant = (g: IndexedGrant) => g.lab.endsWith(`.${probono.ens.labs}`)

/** Test runs (a title with the word "test") stay on the platform, off the front page. */
export const isShowcase = (g: IndexedGrant) => isLabGrant(g) && !/\btest\b/i.test(g.title)

/** Open grants first (they can still take a gift), then active, then the rest; newest first. */
export function pickGrants(
  grants: { grant: IndexedGrant; state: CardState }[],
  count = SHOWN,
): { grant: IndexedGrant; state: CardState }[] {
  const rank: Record<CardState, number> = { open: 0, active: 1, closed: 2, expired: 3 }
  return [...grants]
    .sort(
      (a, b) =>
        rank[a.state] - rank[b.state] ||
        b.grant.request.postedAt.localeCompare(a.grant.request.postedAt),
    )
    .slice(0, count)
}

type MirrorTx = {
  result: string
  token_transfers?: { token_id: string; account: string; amount: number }[]
}

/** USDC in and out of the grant account. A debit back to a donor is a refund; any other debit is spending. */
export function ledgerFrom(transactions: MirrorTx[], account: string): Ledger {
  let raised = 0n
  const donors = new Set<string>()
  const debits: { to: string[]; amount: bigint }[] = []
  for (const tx of transactions) {
    if (tx.result !== 'SUCCESS') continue
    const usdc = (tx.token_transfers ?? []).filter((t) => t.token_id === USDC)
    const own = usdc.find((t) => t.account === account)
    if (!own) continue
    if (own.amount > 0) {
      raised += BigInt(own.amount)
      for (const t of usdc) if (t.amount < 0) donors.add(t.account)
    } else if (own.amount < 0) {
      debits.push({
        to: usdc.filter((t) => t.amount > 0).map((t) => t.account),
        amount: BigInt(-own.amount),
      })
    }
  }
  let spent = 0n
  let refunded = 0n
  for (const d of debits) {
    if (d.to.some((a) => donors.has(a))) refunded += d.amount
    else spent += d.amount
  }
  return { raised, spent, refunded, donors: donors.size }
}

export function formatUsdc(value: bigint, decimals = probono.usdc.decimals): string {
  const scale = 10n ** BigInt(decimals)
  const cents = (value * 100n + scale / 2n) / scale
  const whole = cents / 100n
  const frac = (cents % 100n).toString().padStart(2, '0')
  return `${whole.toLocaleString('en-US')}.${frac}`
}

const day = (seconds: number) =>
  new Date(seconds * 1000).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  })

async function json<T>(url: string, signal: AbortSignal): Promise<T> {
  const res = await fetch(url, { signal })
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`)
  return (await res.json()) as T
}

// Newest first: an ascending read without a start time returns an empty first page. A grant
// account holds a handful of transfers, so one page of 100 covers it.
async function readLedger(account: string, signal: AbortSignal): Promise<Ledger> {
  const page = await json<{ transactions: MirrorTx[] }>(
    `${MIRROR}/api/v1/transactions?account.id=${account}&limit=100`,
    signal,
  )
  return ledgerFrom(page.transactions, account)
}

// ---------- DOM: the same pb-grant markup as the example cards, built with text nodes only ----------

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v)
  node.append(...children)
  return node
}

const TONE: Record<CardState, string> = {
  open: 'info',
  active: 'accent',
  closed: 'neutral',
  expired: 'neutral',
}
const LABEL: Record<CardState, string> = {
  open: 'Open',
  active: 'Active',
  closed: 'Closed',
  expired: 'Expired',
}

/** A status chip, its icon borrowed from an example card of the same tone. */
function chip(state: CardState): HTMLElement {
  const icon = document.querySelector(`.pb-grant .pb-chip[data-tone="${TONE[state]}"] svg`)
  const node = el('span', { class: 'pb-chip', 'data-tone': TONE[state] })
  if (icon) node.append(icon.cloneNode(true))
  node.append(LABEL[state])
  return node
}

function ens(name: string, href: string): HTMLElement {
  const [label, ...rest] = name.split('.')
  const mark = document.querySelector('.pb-grant .pb-ens__mark')
  return el(
    'a',
    { class: 'pb-ens', href },
    mark ? mark.cloneNode(true) : '',
    el(
      'span',
      { class: 'pb-ens__text' },
      el('span', { class: 'pb-ens__label' }, label ?? name),
      el('span', { class: 'pb-ens__parent' }, rest.length ? `.${rest.join('.')}` : ''),
    ),
  )
}

const ARROW = () => document.querySelector('.pb-grant__cta svg')?.cloneNode(true) ?? ''

export function planLine(g: IndexedGrant): string {
  const calls = g.plan.reduce((n, l) => n + l.calls, 0)
  const models = [...new Set(g.plan.map((l) => l.model))]
  const providers = [...new Set(g.plan.map((l) => l.provider))]
  if (calls === 0) return 'The plan has no model calls yet.'
  return `${calls.toLocaleString('en-US')} ${calls === 1 ? 'call' : 'calls'} to ${models.join(', ')} through ${providers.join(', ')}.`
}

function card(g: IndexedGrant, state: CardState, ledger: Ledger): HTMLElement {
  const href = `${PLATFORM}/grants/${encodeURIComponent(g.grantId)}`
  const budget = BigInt(g.budget.value)
  const raised = ledger.raised > budget ? budget : ledger.raised
  const raising = state === 'open' || state === 'expired'
  // Raising: raised of budget. Spending or done: spent of what was raised, as the examples.
  const [part, whole] = raising ? [raised, budget] : [ledger.spent, raised]
  const pct = whole > 0n ? Number((part * 100n) / whole) : 0
  const donors = ledger.donors
    ? ` · ${ledger.donors} ${ledger.donors === 1 ? 'donor' : 'donors'}`
    : ''
  const strong = raising
    ? `${formatUsdc(raised)} USDC raised`
    : `${formatUsdc(ledger.spent)} USDC spent`
  const rest = raising
    ? `of ${formatUsdc(budget)}${donors}`
    : state === 'closed' && ledger.refunded > 0n
      ? `${formatUsdc(ledger.refunded)} refunded`
      : `of ${formatUsdc(raised)}`
  const when =
    state === 'open'
      ? `Raising funds · closes ${day(g.fundBy)}`
      : state === 'active'
        ? `Spending · ends ${day(g.spendBy)}`
        : state === 'expired'
          ? `Funding ended ${day(g.fundBy)}`
          : 'Closed'
  const cta =
    state === 'open'
      ? 'Fund this grant'
      : state === 'active'
        ? 'Follow the spending'
        : 'See the grant'

  return el(
    'article',
    { class: 'pb-grant', 'data-state': state === 'expired' ? 'closed' : state },
    el(
      'p',
      { class: 'pb-grant__meta' },
      chip(state),
      el('span', { class: 'pb-grant__when' }, when),
    ),
    el('h3', { class: 'pb-grant__title' }, el('a', { href }, g.title)),
    el('p', { class: 'pb-grant__body' }, planLine(g)),
    el(
      'div',
      { class: 'pb-progress' },
      el(
        'div',
        { class: 'pb-progress__track' },
        el('div', { class: 'pb-progress__fill', style: `width: ${pct}%` }),
      ),
      el('div', { class: 'pb-progress__labels' }, el('strong', {}, strong), el('span', {}, rest)),
    ),
    el(
      'ul',
      { class: 'pb-grant__rows' },
      el(
        'li',
        { class: 'pb-grant__row' },
        el('span', {}, 'Lab'),
        el(
          'span',
          { class: 'pb-grant__links' },
          ens(g.lab, `${PLATFORM}/labs/${encodeURIComponent(g.lab)}`),
        ),
      ),
      el(
        'li',
        { class: 'pb-grant__row' },
        el('span', {}, 'Grant account'),
        el(
          'span',
          { class: 'pb-grant__links' },
          el(
            'a',
            { class: 'pb-numeric', href: `https://hashscan.io/testnet/account/${g.account}` },
            g.account,
          ),
        ),
      ),
    ),
    el('a', { class: 'pb-btn pb-btn--secondary pb-btn--block pb-grant__cta', href }, cta, ARROW()),
  )
}

/** Swap the example cards for live ones; leave them in place on any failure. */
export async function showLiveGrants(list: HTMLElement): Promise<void> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 8000)
  try {
    const { grants: all } = await json<{ grants: IndexedGrant[] }>(
      `${INDEXER}/grants`,
      controller.signal,
    )
    const grants = all.filter(isShowcase)
    if (grants.length === 0) return
    const now = Date.now()
    const read = await Promise.all(
      grants.map(async (grant) => {
        const ledger = await readLedger(grant.account, controller.signal)
        return { grant, ledger, state: cardState(grant, ledger.raised, now) }
      }),
    )
    const picked = pickGrants(read)
    const cards = picked.map(({ grant, state }) => {
      const ledger = read.find((r) => r.grant === grant)?.ledger
      return el(
        'li',
        { 'data-revealed': '' },
        card(grant, state, ledger ?? { raised: 0n, spent: 0n, refunded: 0n, donors: 0 }),
      )
    })
    list.replaceChildren(...cards)
    list.setAttribute('data-live', '')
    // "Follow a live grant" now has a live grant to follow: the first card shown.
    const first = picked[0]
    const follow = document.querySelector<HTMLAnchorElement>('[data-follow-live]')
    if (first && follow)
      follow.href = `${PLATFORM}/grants/${encodeURIComponent(first.grant.grantId)}`
  } catch {
    // The examples stay.
  } finally {
    clearTimeout(timer)
  }
}

if (typeof document !== 'undefined') {
  const list = document.querySelector<HTMLElement>('[data-live-grants]')
  if (list) void showLiveGrants(list)
}
