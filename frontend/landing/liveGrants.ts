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
  /** The result and closing notices, null while there is none. */
  result: Notice | null
  closed: Notice | null
}
type Notice = { consensusTimestamp: string }

/** The grant account's USDC: credits from donors, debits to providers or back to donors. */
export type Ledger = {
  raised: bigint
  spent: bigint
  refunded: bigint
  donors: number
  /** Debits that paid someone other than a donor, and how many accounts they paid. */
  payments: number
  providers: number
}
const EMPTY: Ledger = { raised: 0n, spent: 0n, refunded: 0n, donors: 0, payments: 0, providers: 0 }
export type CardState = 'open' | 'active' | 'closed' | 'expired'

/** The platform's rule (features/grants/derive.ts), from what the landing can read cheaply. */
export function cardState(g: IndexedGrant, raised: bigint, nowMs: number): CardState {
  const funded = raised >= BigInt(g.budget.value)
  if (g.result != null) return 'closed'
  // A closing notice on a grant that never reached its budget means its gifts went back.
  if (funded) return g.closed != null || nowMs > g.spendBy * 1000 ? 'closed' : 'active'
  return g.closed != null || nowMs > g.fundBy * 1000 ? 'expired' : 'open'
}

/**
 * Only grants posted under a lab name. The platform also checks the name's account in ENS; the
 * indexer lists every request on the feed, test requests from other names included.
 */
export const isLabGrant = (g: IndexedGrant) => g.lab.endsWith(`.${probono.ens.labs}`)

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

/**
 * The hero's grant: the one furthest along (a result, then payments, then gifts), newest first,
 * so the trail shows as many real steps as there are.
 */
export function pickTrail<T extends { grant: IndexedGrant; ledger: Ledger }>(
  read: T[],
): T | undefined {
  const stage = (r: T) =>
    r.grant.result != null ? 3 : r.ledger.payments > 0 ? 2 : r.ledger.raised > 0n ? 1 : 0
  return [...read].sort(
    (a, b) =>
      stage(b) - stage(a) || b.grant.request.postedAt.localeCompare(a.grant.request.postedAt),
  )[0]
}

const plural = (n: number, one: string, many = `${one}s`) =>
  `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`

export type TrailStep = { title: string; detail: string; pending: boolean; link?: string }

/** The hero's three steps for a live grant: gifts, payments, report. Steps not reached are pending. */
export function trailSteps(g: IndexedGrant, l: Ledger): TrailStep[] {
  const budget = BigInt(g.budget.value)
  const funded = l.raised >= budget
  const of = `${formatUsdc(l.raised)} of ${formatUsdc(budget)} USDC`
  const gifts: TrailStep = funded
    ? { title: `Funded by ${plural(l.donors, 'donor')}`, detail: of, pending: false }
    : l.raised > 0n
      ? {
          title: `${plural(l.donors, 'donor')} so far`,
          detail: `${of}, closes ${day(g.fundBy)}`,
          pending: false,
        }
      : {
          title: 'Waiting for the first gift',
          detail: `${of}, closes ${day(g.fundBy)}`,
          pending: true,
        }
  const payments: TrailStep =
    l.payments > 0
      ? {
          title: `${plural(l.payments, 'payment')} to ${plural(l.providers, 'provider')}`,
          detail: `${formatUsdc(l.spent)} of ${formatUsdc(l.raised)} USDC spent`,
          pending: false,
        }
      : {
          title: 'No payments yet',
          detail: funded
            ? `Spending until ${day(g.spendBy)}`
            : 'Calls start once the grant is funded',
          pending: true,
        }
  const refund = l.refunded > 0n ? `, ${formatUsdc(l.refunded)} USDC refunded` : ''
  const report: TrailStep = g.result
    ? {
        title: `Report published${refund}`,
        detail: `On ${day(Number(g.result.consensusTimestamp.split('.')[0]))}`,
        pending: false,
        link: 'Read the report',
      }
    : g.closed
      ? {
          title: funded
            ? `Closed without a report${refund}`
            : `Funding fell short${l.refunded > 0n ? `, ${formatUsdc(l.refunded)} USDC returned` : ''}`,
          detail: `On ${day(Number(g.closed.consensusTimestamp.split('.')[0]))}`,
          pending: false,
        }
      : { title: 'Report not published yet', detail: `Due by ${day(g.spendBy)}`, pending: true }
  return [gifts, payments, report]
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
  let payments = 0
  const providers = new Set<string>()
  for (const d of debits) {
    if (d.to.some((a) => donors.has(a))) refunded += d.amount
    else {
      spent += d.amount
      payments += 1
      for (const a of d.to) providers.add(a)
    }
  }
  return { raised, spent, refunded, donors: donors.size, payments, providers: providers.size }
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

// Newest first: an ascending read without a start time returns an empty first page. A busy
// grant has more than one page (a payment per call), and its gifts are the oldest entries, so
// follow the pages to the start, up to a bound.
const MAX_PAGES = 20
async function readLedger(account: string, signal: AbortSignal): Promise<Ledger> {
  const transactions: MirrorTx[] = []
  let next: string | null = `/api/v1/transactions?account.id=${account}&limit=100`
  for (let i = 0; next && i < MAX_PAGES; i++) {
    const page: { transactions: MirrorTx[]; links?: { next?: string | null } } = await json(
      `${MIRROR}${next}`,
      signal,
    )
    transactions.push(...page.transactions)
    next = page.links?.next ?? null
  }
  return ledgerFrom(transactions, account)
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
          : `Closed ${day(Number((g.result ?? g.closed)?.consensusTimestamp.split('.')[0] ?? g.spendBy))}`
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

/** The hero's "start to finish" panel, filled with a live grant. Built before anything is swapped. */
function trail(aside: HTMLElement, g: IndexedGrant, state: CardState, l: Ledger): () => void {
  const href = `${PLATFORM}/grants/${encodeURIComponent(g.grantId)}`
  const when =
    state === 'open'
      ? `closes ${day(g.fundBy)}`
      : state === 'active'
        ? `until ${day(g.spendBy)}`
        : state === 'expired'
          ? `ended ${day(g.fundBy)}`
          : day(Number((g.result ?? g.closed)?.consensusTimestamp.split('.')[0] ?? g.spendBy))
  const stateNode = [chip(state), when]
  const title = el('p', { class: 'lp-trail-title' }, el('a', { href }, g.title))
  const steps = trailSteps(g, l).map((step, i) =>
    el(
      'li',
      step.pending ? { 'data-pending': '' } : {},
      el('span', { class: 'lp-num', 'aria-hidden': 'true' }, String(i + 1)),
      el(
        'div',
        {},
        el('p', { class: 'lp-step-t' }, step.title),
        el(
          'p',
          { class: 'lp-step-s pb-numeric' },
          step.detail,
          ...(step.link ? [' · ', el('a', { href }, step.link)] : []),
        ),
      ),
    ),
  )
  return () => {
    aside.querySelector('#trail-title')?.replaceChildren('Live grant')
    aside.querySelector('.lp-trail-state')?.replaceChildren(...stateNode)
    aside.querySelector('.lp-trail-title')?.remove()
    aside.querySelector('.lp-trail-head')?.after(title)
    aside.querySelector('.lp-trail')?.replaceChildren(...steps)
    aside.setAttribute('data-live', '')
  }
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
    const grants = all.filter(isLabGrant)
    if (grants.length === 0) return
    const now = Date.now()
    const read = await Promise.all(
      grants.map(async (grant) => {
        const ledger = await readLedger(grant.account, controller.signal)
        return { grant, ledger, state: cardState(grant, ledger.raised, now) }
      }),
    )
    const picked = pickGrants(read)
    const hero = pickTrail(read)
    const aside = document.querySelector<HTMLElement>('[data-live-trail]')
    // Build the hero first: its chip borrows an icon from the example cards about to go.
    const showTrail = hero && aside ? trail(aside, hero.grant, hero.state, hero.ledger) : null
    const cards = picked.map(({ grant, state }) => {
      const ledger = read.find((r) => r.grant === grant)?.ledger
      return el('li', { 'data-revealed': '' }, card(grant, state, ledger ?? EMPTY))
    })
    showTrail?.()
    list.replaceChildren(...cards)
    list.setAttribute('data-live', '')
    // "Follow a live grant" now has a live grant to follow: the one in the hero beside it.
    const target = hero ?? picked[0]
    const follow = document.querySelector<HTMLAnchorElement>('[data-follow-live]')
    if (target && follow)
      follow.href = `${PLATFORM}/grants/${encodeURIComponent(target.grant.grantId)}`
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
