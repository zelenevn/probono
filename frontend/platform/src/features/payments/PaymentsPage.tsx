import { useQuery } from '@tanstack/react-query'
import { type KeyboardEvent, type ReactNode, useEffect, useMemo, useRef } from 'react'
import { Link, useLocation, useSearchParams } from 'react-router'
import { probono } from '../../integrations/probono'
import { formatAmount, formatMoney } from '../../shared/amount'
import { hashscanAccount, hashscanTopic, hashscanTransaction } from '../../shared/explorer'
import { QueryState } from '../../shared/QueryState'
import { formatDay, formatDayClock, formatDayTime, formatTime } from '../../shared/time'
import { shortTxId, toDisplayTxId } from '../../shared/txid'
import { Chip } from '../../shared/ui/Chip'
import { EnsName } from '../../shared/ui/EnsName'
import { ExtLink } from '../../shared/ui/ExtLink'
import { HashId } from '../../shared/ui/HashId'
import { Page } from '../../shared/ui/Page'
import { useGrants } from '../grants/queries'
import {
  emptyGrantIndex,
  type GrantIndex,
  grantIndex,
  grantOf,
  matchesGrant,
  type PaymentGrant,
} from './grants'
import type { PaymentState } from './model'
import s from './PaymentsPage.module.css'
import { paymentsQuery } from './queries'
import type {
  PaymentsPage as Data,
  PagePayment,
  PageReceipt,
  PaymentsSource,
  ReceiptCheck,
} from './source'

const PROBLEMS: Record<ReceiptCheck, string> = {
  // The indexer's reasons
  no_transfer: 'No payment out of the escrow has this transaction ID',
  not_from_payee: 'Posted by an account other than the payee',
  amount_mismatch: 'Amount differs from the payment',
  late: 'Posted after the receipt window',
  // The browser's own, when it reads the Mirror Node directly
  'no-payment': 'Names no settled payment to a provider',
  'wrong-provider': "The provider's ENS account was not the one paid",
  'wrong-amount': 'Amount differs from the payment',
  duplicate: 'An earlier receipt already matched this payment',
}

const minutes = (ms: number) => `${Math.round(ms / 60_000)} minutes`
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

// ---------------------------------------------------------------------------------------------
// View state, kept in the URL so links and reloads keep the tab and the filters

type Tab = 'payments' | 'receipts'
type StatusFilter = 'all' | PaymentState
type CheckFilter = 'all' | 'counts' | 'not-counted'

const TABS: { value: Tab; label: string }[] = [
  { value: 'payments', label: 'Payments' },
  { value: 'receipts', label: 'Receipts' },
]
const STATUSES: { value: StatusFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'matched', label: 'Matched' },
  { value: 'awaiting', label: 'Awaiting' },
  { value: 'unmatched', label: 'Unmatched' },
]
const CHECKS: { value: CheckFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'counts', label: 'Counts' },
  { value: 'not-counted', label: 'Not counted' },
]

const pick = <T extends string>(options: { value: T }[], raw: string | null, fallback: T): T =>
  options.find((o) => o.value === raw)?.value ?? fallback

type View = { tab: Tab; status: StatusFilter; provider: string; grant: string; check: CheckFilter }
/** Sets several view keys at once; '' or a default value removes the key. */
type SetParam = (patch: Partial<Record<keyof View, string>>) => void

export function PaymentsPage() {
  const query = useQuery(paymentsQuery)
  // The grant list names each payment's grant (title, and the id when the Mirror Node answered).
  // Shared with the grant list page; without it the page still shows the grant accounts.
  const grantList = useGrants().data?.grants
  const grants = useMemo(() => (grantList ? grantIndex(grantList) : emptyGrantIndex), [grantList])
  const [params, setParams] = useSearchParams()
  const view: View = {
    tab: pick(TABS, params.get('tab'), 'payments'),
    status: pick(STATUSES, params.get('status'), 'all'),
    provider: params.get('provider') ?? '',
    grant: params.get('grant') ?? '',
    check: pick(CHECKS, params.get('check'), 'all'),
  }
  // The defaults stay out of the URL.
  const setParam: SetParam = (patch) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev)
        for (const [key, value] of Object.entries(patch)) {
          if (value && value !== 'all' && !(key === 'tab' && value === 'payments'))
            next.set(key, value)
          else next.delete(key)
        }
        return next
      },
      { replace: true },
    )

  return (
    <Page className={s.page}>
      <header className={s.head}>
        <div className={s.intro}>
          <h1 className="pb-title">Payments</h1>
          <p className={s.lede}>
            Every USDC payment to a provider, read from the Hedera ledger, with the usage receipt
            that accounts for it.
          </p>
        </div>
        {query.data && <SourceNote source={query.data.source} readAt={query.dataUpdatedAt} />}
      </header>

      <QueryState query={query}>
        {(data) => (
          <>
            <Numbers data={data} />
            <Tabs data={data} grants={grants} view={view} setParam={setParam} />
            <HowItWorks data={data} />
          </>
        )}
      </QueryState>
    </Page>
  )
}

function SourceNote({ source, readAt }: { source: PaymentsSource; readAt: number }) {
  if (source.kind === 'mirror') {
    return (
      <p className={s.readAt} title={source.indexerError}>
        <span className={s.dot} data-tone="warning" aria-hidden="true" />
        <span>
          Read from the Mirror Node directly; the indexer is unavailable. Read at{' '}
          {formatTime(readAt, true)}, refreshes every 5 seconds.
        </span>
      </p>
    )
  }
  return (
    <p className={s.readAt}>
      <span className={s.dot} data-tone="success" aria-hidden="true" />
      <span>
        {source.indexedAt ? (
          <>Read from the Probono indexer at {formatTime(source.indexedAt, true)}.</>
        ) : (
          <>
            Read from the Probono indexer, which has not finished its first read since it started.
          </>
        )}{' '}
        It reads the ledger once a minute; this page asks it every 5 seconds.
      </span>
    </p>
  )
}

// ---------------------------------------------------------------------------------------------
// Numbers

/** The total paid per token, so a second token never gets added into USDC. */
function totals(payments: PagePayment[], fallback: Data['token']) {
  const byUnit = new Map<string, { value: bigint; decimals: number; symbol: string }>()
  for (const p of payments) {
    const key = `${p.unit.symbol}/${p.unit.decimals}`
    const sum = byUnit.get(key) ?? { value: 0n, ...p.unit }
    sum.value += p.amount
    byUnit.set(key, sum)
  }
  return byUnit.size > 0 ? [...byUnit.values()] : [{ value: 0n, ...fallback }]
}

function Numbers({ data }: { data: Data }) {
  const { payments, receipts } = data
  const count = (state: PaymentState) => payments.filter((p) => p.state === state).length
  const awaiting = count('awaiting')
  const notCounted = receipts.filter((r) => r.problem).length
  return (
    <dl className={s.numbers} aria-label="In numbers">
      <div>
        <dt>Paid</dt>
        <dd>
          {totals(payments, data.token).map((t) => (
            <span key={t.symbol} className={s.figure}>
              <span className="pb-numeric">{formatMoney(t)}</span>{' '}
              <span className={s.unit}>{t.symbol}</span>
            </span>
          ))}
          <span className={s.sub}>{plural(payments.length, 'payment')}</span>
        </dd>
      </div>
      <div>
        <dt>Matched</dt>
        <dd>
          <span className={`${s.figure} pb-numeric`}>{count('matched')}</span>
          <span className={s.sub}>of {payments.length}</span>
        </dd>
      </div>
      <div>
        <dt>Unmatched</dt>
        <dd>
          <span className={`${s.figure} pb-numeric`}>{count('unmatched')}</span>
          {awaiting > 0 && <span className={s.sub}>{awaiting} awaiting a receipt</span>}
        </dd>
      </div>
      <div>
        <dt>Receipts not counted</dt>
        <dd>
          <span className={`${s.figure} pb-numeric`}>{notCounted}</span>
          <span className={s.sub}>of {receipts.length}</span>
        </dd>
      </div>
    </dl>
  )
}

// ---------------------------------------------------------------------------------------------
// Tabs (WAI-ARIA tabs pattern: arrow keys, Home and End move between them and select them)

type PanelProps = { data: Data; grants: GrantIndex; view: View; setParam: SetParam }

function Tabs({ data, grants, view, setParam }: PanelProps) {
  const refs = useRef<(HTMLButtonElement | null)[]>([])
  const counts: Record<Tab, number> = {
    payments: data.payments.length,
    receipts: data.receipts.length,
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = TABS.findIndex((t) => t.value === view.tab)
    const next =
      event.key === 'ArrowRight'
        ? (index + 1) % TABS.length
        : event.key === 'ArrowLeft'
          ? (index - 1 + TABS.length) % TABS.length
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? TABS.length - 1
              : null
    if (next === null) return
    event.preventDefault()
    const target = TABS[next]
    if (!target) return
    setParam({ tab: target.value })
    refs.current[next]?.focus()
  }

  return (
    <div className={s.tabbed}>
      <div
        className={s.tabs}
        role="tablist"
        aria-label="Payments and receipts"
        onKeyDown={onKeyDown}
      >
        {TABS.map((t, i) => (
          <button
            key={t.value}
            ref={(el) => {
              refs.current[i] = el
            }}
            type="button"
            role="tab"
            id={`payments-tab-${t.value}`}
            className={s.tab}
            aria-selected={view.tab === t.value}
            aria-controls="payments-panel"
            tabIndex={view.tab === t.value ? 0 : -1}
            onClick={() => setParam({ tab: t.value })}
          >
            {t.label} <span className={s.tabCount}>{counts[t.value]}</span>
          </button>
        ))}
      </div>
      <div
        className={s.panel}
        role="tabpanel"
        id="payments-panel"
        aria-labelledby={`payments-tab-${view.tab}`}
      >
        {view.tab === 'payments' ? (
          <PaymentsPanel data={data} grants={grants} view={view} setParam={setParam} />
        ) : (
          <ReceiptsPanel data={data} view={view} setParam={setParam} />
        )}
      </div>
    </div>
  )
}

function Filters<T extends string>({
  label,
  options,
  value,
  count,
  onChange,
}: {
  label: string
  options: { value: T; label: string }[]
  value: T
  count: (value: T) => number
  onChange: (value: T) => void
}) {
  return (
    <fieldset className={s.filters}>
      <legend className="pb-visually-hidden">{label}</legend>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          className={s.filter}
          aria-pressed={value === o.value}
          onClick={() => onChange(o.value)}
        >
          {o.label} <span className={s.filterCount}>{count(o.value)}</span>
        </button>
      ))}
    </fieldset>
  )
}

function Empty({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className={s.empty}>
      <h3 className="pb-card__title">{title}</h3>
      <p className={s.muted}>{children}</p>
    </div>
  )
}

// ---------------------------------------------------------------------------------------------
// Payments tab

/** An account can sit under several provider names. Show the active ones; fall back to the
 * delisted names only when no active provider uses the account. */
function payeeNames(data: Data, account: string) {
  const all = data.namesByAccount[account] ?? []
  const active = all.filter((n) => !n.delisted)
  return active.length > 0 ? active : all
}

const labelOf = (name: string) => name.split('.')[0] ?? name

/** The `provider` filter takes a payee account, or a provider ENS name that holds one. */
function providerAccount(data: Data, value: string) {
  if (!value || data.namesByAccount[value]) return value
  const name = value.toLowerCase()
  const found = Object.entries(data.namesByAccount).find(([, names]) =>
    names.some((n) => n.name.toLowerCase() === name),
  )
  return found?.[0] ?? value
}

function PaymentsPanel({ data, grants, view, setParam }: PanelProps) {
  const { payments, accounts, source } = data

  if (source.kind === 'indexer' && payments.length === 0) {
    return (
      <Empty title="No payments yet">
        The indexer has recorded no USDC payment out of the escrow to a provider. A payment shows
        here within a minute or so after a lab pays for a call.
      </Empty>
    )
  }
  if (accounts.length === 0) {
    return (
      <Empty title="No provider accounts to watch">
        Payments are read for the <span className="mono">hedera.account</span> of each approved
        provider in ENS. No provider has one set right now.
      </Empty>
    )
  }
  if (payments.length === 0) {
    return (
      <Empty title="No payments yet">
        No USDC payment to {accounts.length === 1 ? 'the provider account' : 'provider accounts'}{' '}
        {accounts.map((a, i) => (
          <span key={a}>
            {i > 0 && ', '}
            <ExtLink className="pb-hash" href={hashscanAccount(a)}>
              {a}
            </ExtLink>
          </span>
        ))}{' '}
        has settled. A payment shows here a few seconds after a lab pays for a call.
      </Empty>
    )
  }

  const rows = payments.map((p) => ({ payment: p, grant: grantOf(p, grants) }))
  const payees = [...new Set(payments.map((p) => p.payee))].sort()
  // A filter from a link stays on also when nothing matches it, so a grant or provider without
  // payments shows "no payments" rather than everyone's.
  const provider = providerAccount(data, view.provider)
  const grantOptions = new Map<string, string>()
  for (const { grant: g } of rows) {
    if (g && !grantOptions.has(g.key)) grantOptions.set(g.key, g.title ?? g.id ?? g.key)
  }
  // `grant` may be an id or an account; the select shows it under the matching grant's key.
  const grant = view.grant
  const grantKey = grant
    ? (rows.find((r) => matchesGrant(r.grant, grant))?.grant?.key ?? grant)
    : ''
  if (grantKey && !grantOptions.has(grantKey)) {
    const known = grants.byId.get(grantKey) ?? grants.byAccount.get(grantKey)
    grantOptions.set(grantKey, known?.title ?? grantKey)
  }
  const filtered = rows.filter(
    (r) => (!provider || r.payment.payee === provider) && (!grant || matchesGrant(r.grant, grant)),
  )
  const ofFilters = filtered.map((r) => r.payment)
  const shown =
    view.status === 'all' ? filtered : filtered.filter((r) => r.payment.state === view.status)
  const providerOptions = provider && !payees.includes(provider) ? [...payees, provider] : payees

  return (
    <>
      <div className={s.toolbar}>
        <Filters
          label="Receipt status"
          options={STATUSES}
          value={view.status}
          count={(v) =>
            v === 'all' ? ofFilters.length : ofFilters.filter((p) => p.state === v).length
          }
          onChange={(v) => setParam({ status: v })}
        />
        {grantOptions.size > 1 && (
          <div className={s.select}>
            <label className={s.selectLabel} htmlFor="payments-grant">
              Grant
            </label>
            <select
              className="pb-input"
              id="payments-grant"
              value={grantKey}
              onChange={(e) => setParam({ grant: e.target.value })}
            >
              <option value="">All grants</option>
              {[...grantOptions].map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
          </div>
        )}
        {providerOptions.length > 1 && (
          <div className={s.select}>
            <label className={s.selectLabel} htmlFor="payments-provider">
              Provider
            </label>
            <select
              className="pb-input"
              id="payments-provider"
              value={provider}
              onChange={(e) => setParam({ provider: e.target.value })}
            >
              <option value="">All providers</option>
              {providerOptions.map((a) => {
                const names = payeeNames(data, a)
                const first = names[0]
                return (
                  <option key={a} value={a}>
                    {first ? `${first.name}${names.length > 1 ? ` +${names.length - 1}` : ''}` : a}
                  </option>
                )
              })}
            </select>
          </div>
        )}
      </div>
      <p className="pb-visually-hidden" role="status">
        {shown.length} of {payments.length} payments shown.
      </p>
      {shown.length === 0 ? (
        <div className={s.empty}>
          <h3 className="pb-card__title">No payments match these filters</h3>
          <button
            type="button"
            className="pb-btn pb-btn--ghost pb-btn--sm"
            onClick={() => setParam({ status: '', provider: '', grant: '' })}
          >
            Show all payments
          </button>
        </div>
      ) : (
        <div className={s.tableBox}>
          <table className={s.table}>
            <caption className="pb-visually-hidden">
              USDC payments to providers, newest first
            </caption>
            <thead>
              <tr>
                <th scope="col">Settled, UTC</th>
                <th scope="col" className={s.wide}>
                  Provider
                </th>
                <th scope="col" className={s.wide}>
                  Grant
                </th>
                <th scope="col" className={s.right}>
                  Amount
                </th>
                <th scope="col">Receipt</th>
                <th scope="col">Transaction</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => (
                <PaymentRow key={r.payment.txId} payment={r.payment} grant={r.grant} data={data} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  )
}

function Provider({ data, account }: { data: Data; account: string }) {
  const [first, ...more] = payeeNames(data, account)
  const accountLink = (
    <ExtLink className="pb-hash" href={hashscanAccount(account)}>
      {account}
    </ExtLink>
  )
  if (!first) return accountLink
  return (
    <span className={`${s.provider} ${s.shrink}`}>
      <span className={s.names}>
        <EnsName name={first.name} unresolved={first.delisted} />
        {more.map((n) => (
          <span key={n.name} className={s.more} title={n.name}>
            + {labelOf(n.name)}
          </span>
        ))}
      </span>
      <span className={s.small}>{accountLink}</span>
    </span>
  )
}

function ReceiptNote({ payment: p, windowMs }: { payment: PagePayment; windowMs: number }) {
  if (p.state === 'matched' && p.receipt !== null) {
    return (
      <Link className={s.note} to={`/payments?tab=receipts&check=counts#receipt-${p.receipt}`}>
        receipt #{p.receipt}
      </Link>
    )
  }
  if (p.state === 'awaiting') {
    const left = Math.max(1, Math.ceil((windowMs - (Date.now() - p.consensusAt)) / 60_000))
    return <span className={s.note}>waiting, {left} min left</span>
  }
  if (p.state === 'unmatched') {
    return <span className={s.note}>no receipt in {Math.round(windowMs / 60_000)} min</span>
  }
  return null
}

function TxCell({ txId }: { txId: string }) {
  const full = toDisplayTxId(txId)
  return (
    <span className={s.tx}>
      <HashId value={full} display={shortTxId(txId)} label={`transaction ID ${full}`} />
      <ExtLink className={s.small} href={hashscanTransaction(txId)}>
        HashScan
      </ExtLink>
    </span>
  )
}

/** The paying grant: its title linking to the grant page, and the grant account under it. */
function Grant({ grant: g }: { grant: PaymentGrant | null }) {
  if (!g) return <span className={s.muted}>Not shown</span>
  const accountLink = g.account && (
    <ExtLink className="pb-hash" href={hashscanAccount(g.account)}>
      {g.account}
    </ExtLink>
  )
  if (!g.id) return accountLink
  return (
    <span className={s.grant}>
      <Link
        className={s.grantTitle}
        to={`/grants/${encodeURIComponent(g.id)}`}
        title={g.title ?? g.id}
      >
        {g.title ?? g.id}
      </Link>
      {accountLink && <span className={s.small}>{accountLink}</span>}
    </span>
  )
}

function PaymentRow({
  payment: p,
  grant,
  data,
}: {
  payment: PagePayment
  grant: PaymentGrant | null
  data: Data
}) {
  return (
    <tr data-state={p.state}>
      <th scope="row" className={s.nowrap}>
        <time
          dateTime={new Date(p.consensusAt).toISOString()}
          title={formatDayTime(p.consensusAt, true)}
        >
          {formatDayClock(p.consensusAt)}
        </time>
      </th>
      <td data-label="Provider">
        <Provider data={data} account={p.payee} />
      </td>
      <td data-label="Grant">
        <Grant grant={grant} />
      </td>
      <td data-label="Amount" className={`${s.nowrap} ${s.right} pb-numeric`}>
        <Money value={p.amount} unit={p.unit} />
      </td>
      <td data-label="Receipt">
        <span className={s.receipt}>
          {p.state === 'matched' && <Chip status="matched" />}
          {p.state === 'awaiting' && <Chip tone="info">Awaiting</Chip>}
          {p.state === 'unmatched' && <Chip status="unmatched" />}
          <ReceiptNote payment={p} windowMs={data.windowMs} />
        </span>
      </td>
      <td data-label="Transaction">
        <TxCell txId={p.txId} />
      </td>
    </tr>
  )
}

function Money({ value, unit }: { value: bigint; unit: { decimals: number; symbol: string } }) {
  return (
    <span className={s.money}>
      <span className={s.amount}>{formatMoney({ value, decimals: unit.decimals })}</span>{' '}
      <span className={s.unit}>{unit.symbol}</span>
    </span>
  )
}

// ---------------------------------------------------------------------------------------------
// Receipts tab

function ReceiptsPanel({ data, view, setParam }: { data: Data; view: View; setParam: SetParam }) {
  const { receipts, ignored, receiptTopic } = data
  // The indexer may read another topic than the shared receipt log, such as the gateway's scratch
  // topic. Say so, so the topic link is not taken for the shared log.
  const sharedLog = receiptTopic === probono.topics.receipts.id
  const counted = receipts.filter((r) => !r.problem)
  const notCounted = receipts.filter((r) => r.problem)
  const showCounted = view.check !== 'not-counted'
  const showNot = view.check !== 'counts'
  // "receipt #16" on a payment links here with #receipt-16: bring that row into view.
  const { hash } = useLocation()
  useEffect(() => {
    if (hash.startsWith('#receipt-')) document.getElementById(hash.slice(1))?.scrollIntoView()
  }, [hash])

  return (
    <>
      <p className={s.meta}>
        {sharedLog ? 'From the receipt log, topic' : 'From the receipt topic'}{' '}
        <ExtLink className="pb-hash" href={hashscanTopic(receiptTopic)}>
          {receiptTopic}
        </ExtLink>
        {!sharedLog && <> (not the shared receipt log {probono.topics.receipts.id})</>}
        {ignored > 0 && <> · {plural(ignored, 'ignored message')}</>}
      </p>

      {receipts.length === 0 ? (
        <Empty title="No receipts yet">
          After each paid call, the provider posts a <span className="mono">usage.receipt</span> to
          this topic naming the payment, the model and the tokens used. None has been posted
          {ignored > 0 ? ' in a valid form' : ''} so far.
        </Empty>
      ) : (
        <>
          <div className={s.toolbar}>
            <Filters
              label="Receipt check"
              options={CHECKS}
              value={view.check}
              count={(v) =>
                v === 'all' ? receipts.length : v === 'counts' ? counted.length : notCounted.length
              }
              onChange={(v) => setParam({ check: v })}
            />
          </div>
          {showNot && notCounted.length > 0 && <NotCounted data={data} receipts={notCounted} />}
          {showCounted && counted.length > 0 && (
            <div className={s.tableBox}>
              <ReceiptTable
                data={data}
                receipts={counted}
                caption="Usage receipts that count, newest first"
                counted
              />
            </div>
          )}
          {((view.check === 'counts' && counted.length === 0) ||
            (view.check === 'not-counted' && notCounted.length === 0)) && (
            <div className={s.empty}>
              <h3 className="pb-card__title">
                {view.check === 'counts' ? 'No receipt counts yet' : 'Every receipt counts'}
              </h3>
              <button
                type="button"
                className="pb-btn pb-btn--ghost pb-btn--sm"
                onClick={() => setParam({ check: '' })}
              >
                Show all receipts
              </button>
            </div>
          )}
        </>
      )}
    </>
  )
}

/** Receipts that do not count, one box per reason, so each reason is said once. */
function NotCounted({ data, receipts }: { data: Data; receipts: PageReceipt[] }) {
  const groups = new Map<ReceiptCheck, PageReceipt[]>()
  for (const r of receipts) {
    if (!r.problem) continue
    groups.set(r.problem, [...(groups.get(r.problem) ?? []), r])
  }
  const sorted = [...groups.entries()].sort((a, b) => b[1].length - a[1].length)
  return (
    <div className={s.groups}>
      {sorted.map(([problem, list]) => {
        const byProvider = new Map<string, number>()
        for (const r of list)
          byProvider.set(r.body.provider, (byProvider.get(r.body.provider) ?? 0) + 1)
        const providers = [...byProvider.entries()].sort((a, b) => b[1] - a[1])
        const times = list.map((r) => r.consensusAt)
        const first = formatDay(Math.min(...times))
        const last = formatDay(Math.max(...times))
        return (
          <section key={problem} className={s.group} aria-label={PROBLEMS[problem]}>
            <p className={s.groupText}>
              <strong>
                {plural(list.length, 'receipt')} {list.length === 1 ? 'does' : 'do'} not count.
              </strong>{' '}
              {PROBLEMS[problem]}.
            </p>
            <p className={s.groupMeta}>
              From{' '}
              {providers.map(([name, n], i) => (
                <span key={name}>
                  {i > 0 && (i === providers.length - 1 ? ' and ' : ', ')}
                  <span className={s.groupName}>{name}</span> ({n})
                </span>
              ))}
              , posted {first === last ? first : `${first} to ${last}`}.
            </p>
            <details className={s.details}>
              <summary>Show the {plural(list.length, 'receipt')}</summary>
              <ReceiptTable
                data={data}
                receipts={list}
                caption={`Receipts that do not count: ${PROBLEMS[problem]}`}
                counted={false}
              />
            </details>
          </section>
        )
      })}
    </div>
  )
}

function ReceiptTable({
  data,
  receipts,
  caption,
  counted,
}: {
  data: Data
  receipts: PageReceipt[]
  caption: string
  counted: boolean
}) {
  return (
    <table className={`${s.table} ${counted ? '' : s.compact}`}>
      <caption className="pb-visually-hidden">{caption}</caption>
      <thead>
        <tr>
          <th scope="col">#</th>
          <th scope="col">Posted, UTC</th>
          <th scope="col" className={s.wide}>
            Provider
          </th>
          <th scope="col">Call</th>
          <th scope="col" className={s.right}>
            Amount
          </th>
          <th scope="col">{counted ? 'Matches' : 'Payment named'}</th>
        </tr>
      </thead>
      <tbody>
        {receipts.map((r) => (
          <ReceiptRow key={r.sequence} receipt={r} data={data} counted={counted} />
        ))}
      </tbody>
    </table>
  )
}

function ReceiptRow({
  receipt: r,
  data,
  counted,
}: {
  receipt: PageReceipt
  data: Data
  counted: boolean
}) {
  const { body } = r
  const unit = r.unit ?? data.token
  const payment = counted ? data.payments.find((p) => p.txId === body.txId) : undefined
  return (
    <tr id={`receipt-${r.sequence}`} data-state={r.problem ? 'invalid' : 'matched'}>
      <th scope="row" className={s.seq}>
        #{r.sequence}
      </th>
      <td data-label="Posted" className={s.nowrap}>
        <time
          dateTime={new Date(r.consensusAt).toISOString()}
          title={formatDayTime(r.consensusAt, true)}
        >
          {formatDayClock(r.consensusAt)}
        </time>
      </td>
      <td data-label="Provider">
        <span className={`${s.names} ${s.shrink}`}>
          <EnsName name={body.provider} />
        </span>
      </td>
      <td data-label="Call">
        <span className={s.call}>
          <span className={s.model} title={body.model}>
            {body.model}
          </span>
          <span className={`${s.small} pb-numeric`}>
            {body.tokensIn.toLocaleString('en-US')} in · {body.tokensOut.toLocaleString('en-US')}{' '}
            out
          </span>
        </span>
      </td>
      <td
        data-label="Amount"
        className={`${s.nowrap} ${s.right} pb-numeric`}
        title={formatAmount({ value: BigInt(body.amount), ...unit })}
      >
        <Money value={BigInt(body.amount)} unit={unit} />
      </td>
      <td data-label={counted ? 'Matches' : 'Payment named'}>
        <span className={s.receipt}>
          {payment && <span className={s.note}>{formatDayClock(payment.consensusAt)} payment</span>}
          <TxCell txId={body.txId} />
        </span>
      </td>
    </tr>
  )
}

// ---------------------------------------------------------------------------------------------
// How it works

function HowItWorks({ data }: { data: Data }) {
  const { windowMs, source, ignored } = data
  return (
    <section className={s.how} aria-labelledby="payments-how">
      <h2 id="payments-how" className="pb-visually-hidden">
        How payments and receipts are matched
      </h2>
      <div>
        <h3>Matched</h3>
        <p>
          The provider posted a <span className="mono">usage.receipt</span> naming the payment's
          transaction, for the same amount, under the ENS name whose account was paid.
        </p>
      </div>
      <div>
        <h3>Awaiting, then unmatched</h3>
        <p>
          A receipt is awaited for {minutes(windowMs)} after the payment settles. With no valid
          receipt by then, the payment is unmatched.
          {source.kind === 'indexer' &&
            ' The indexer calls it unmatched only once it has read the receipt log past the window.'}
        </p>
      </div>
      <div>
        <h3>Not counted</h3>
        <p>
          Anyone can post to the receipt topic. A receipt counts only if it names a real payment;
          the first reason it fails is shown.
          {source.kind === 'indexer' &&
            ' The indexer keeps every usage.receipt on the topic, valid or not.'}
          {ignored > 0 &&
            ' Messages that are not a valid usage.receipt, including other message types, are counted and ignored.'}
        </p>
      </div>
    </section>
  )
}
