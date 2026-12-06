import { Link, useLocation, useParams } from 'react-router'
import { probono } from '../../integrations/probono'
import { type Amount, formatMoney } from '../../shared/amount'
import { hashscanAccount } from '../../shared/explorer'
import { QueryState } from '../../shared/QueryState'
import { usePageMeta } from '../../shared/seo/pageMeta'
import { formatDay } from '../../shared/time'
import { Chip } from '../../shared/ui/Chip'
import { EnsName } from '../../shared/ui/EnsName'
import { ExtLink } from '../../shared/ui/ExtLink'
import { HashId } from '../../shared/ui/HashId'
import { Page } from '../../shared/ui/Page'
import s from './LabUsage.module.css'
import { useLabUsage } from './queries'
import type { CallsRow, UsageRow } from './usage'
import type { LabUsagePage as Usage } from './usageSource'

const STATE_ORDER = ['awaiting_request', 'open', 'active', 'closed', 'expired'] as const

const usdc = (value: bigint): Amount => ({
  value,
  decimals: probono.usdc.decimals,
  symbol: 'USDC',
})
const money = (v: bigint) => formatMoney(usdc(v))

export function LabUsagePage() {
  const { ensName = '' } = useParams()
  const query = useLabUsage(ensName)
  const { pathname } = useLocation()
  usePageMeta(
    ensName
      ? {
          title: `${ensName}: grants and spending`,
          description: `Grants by ${ensName} on Probono, with what each one raised, spent and returned, read from the Hedera ledger.`,
        }
      : null,
    pathname,
  )
  return (
    <Page>
      <QueryState query={query}>{(usage) => <UsageView usage={usage} />}</QueryState>
    </Page>
  )
}

function UsageView({ usage }: { usage: Usage }) {
  const { lab, account, totals, rows, calls } = usage
  const counts = STATE_ORDER.map(
    (state) => [state, rows.filter((g) => g.state === state).length] as const,
  ).filter(([, n]) => n > 0)

  return (
    <>
      <header className={s.intro}>
        <span className={s.ens}>
          <EnsName name={lab} unresolved={rows.length === 0} />
        </span>
        <h1 className="pb-title">Lab usage</h1>
        <p className={s.lede}>
          This lab's grants, with what each one raised, spent and returned, read from the ledger.
        </p>
        <div className={s.meta}>
          {account && (
            <span className={s.metaItem}>
              Lab account <HashId value={account} label="lab account ID" />
              <ExtLink href={hashscanAccount(account)}>
                <span className="pb-visually-hidden">Lab account on </span>HashScan
              </ExtLink>
            </span>
          )}
          <Link to={`/?q=${encodeURIComponent(lab)}`}>This lab in the grant list</Link>
        </div>
      </header>

      {usage.liveError && (
        <p className="pb-notice" role="status">
          Live grants couldn't be read: {usage.liveError} Showing sample grants only.
        </p>
      )}
      {usage.signerProblem && (
        <p className="pb-notice" role="status">
          {usage.signerProblem} The figures below are read from the grant accounts; calls by
          provider and model and each grant's balance are not available.
        </p>
      )}

      <dl className={s.stats}>
        <div className={s.stat}>
          <dt className="pb-eyebrow">Grants</dt>
          <dd>
            {rows.length}{' '}
            {counts.length > 0 && (
              <small>{counts.map(([st, n]) => `${n} ${st.replace('_', ' ')}`).join(' · ')}</small>
            )}
          </dd>
        </div>
        <Stat label="Budget" value={totals.budget} />
        <Stat label="Raised" value={totals.raised} />
        <Stat label="Spent" value={totals.spent} />
        <Stat label="Returned" value={totals.returned} />
      </dl>

      <GrantsTable rows={rows} />
      <CallsCard usage={usage} calls={calls} />
    </>
  )
}

function Stat({ label, value }: { label: string; value: bigint }) {
  return (
    <div className={s.stat}>
      <dt className="pb-eyebrow">{label}</dt>
      <dd>
        {money(value)} <small>USDC</small>
      </dd>
    </div>
  )
}

function grantNote(g: UsageRow) {
  switch (g.state) {
    case 'awaiting_request':
      return 'Grant account created; waiting for the request'
    case 'open':
      return `${money(g.raised)} of ${money(g.budget)} USDC raised, funding closes ${formatDay(g.fundingDeadline)}`
    case 'active':
      return `Spending closes ${formatDay(g.spendingDeadline)}`
    case 'closed':
      return 'Spending ended'
    case 'expired':
      return 'Funding fell short by the deadline; gifts are returned'
  }
}

function GrantsTable({ rows }: { rows: UsageRow[] }) {
  return (
    <section className="pb-card" aria-labelledby="lab-grants">
      <h2 id="lab-grants" className="pb-card__title">
        Grants
      </h2>
      {rows.length === 0 ? (
        <p className={s.muted}>
          No grant from this lab yet. A grant shows here once the lab posts its request.
        </p>
      ) : (
        // biome-ignore lint/a11y/noNoninteractiveTabindex: the table scrolls sideways on phones; keyboard users need to reach it
        <section className={s.tableBox} tabIndex={0} aria-labelledby="lab-grants">
          <table className={s.table}>
            <caption className="pb-visually-hidden">Grants, amounts in USDC</caption>
            <thead>
              <tr>
                <th scope="col">Grant</th>
                <th scope="col">Status</th>
                <th scope="col" className={s.r}>
                  Budget
                </th>
                <th scope="col" className={s.r}>
                  Raised
                </th>
                <th scope="col" className={s.r}>
                  Spent
                </th>
                <th scope="col" className={s.r}>
                  Returned
                </th>
                <th scope="col" className={s.r}>
                  Balance
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((g) => (
                <tr key={g.id}>
                  <td>
                    <Link to={`/grants/${encodeURIComponent(g.id)}`}>
                      {g.id} · {g.title}
                    </Link>
                    {g.sample && <span className="pb-sample">Sample</span>}
                    <br />
                    <span className={s.muted}>
                      {grantNote(g)}
                      {g.source === 'feed' && ' · balance and calls not available'}
                    </span>
                    {!g.sample && (
                      <>
                        {' '}
                        <Link to={`/payments?grant=${encodeURIComponent(g.id)}`}>Payments</Link>
                      </>
                    )}
                  </td>
                  <td>
                    <Chip status={g.state} />
                  </td>
                  <td className={s.r}>{money(g.budget)}</td>
                  <td className={s.r}>{money(g.raised)}</td>
                  <td className={s.r}>{money(g.spent)}</td>
                  <td className={s.r}>{money(g.returned)}</td>
                  <td className={s.r}>{g.balance === null ? '—' : money(g.balance)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </section>
  )
}

function CallsCard({ usage, calls }: { usage: Usage; calls: CallsRow[] }) {
  let max = 0n
  for (const c of calls) if (c.spent > max) max = c.spent
  const width = (v: bigint) => (max === 0n ? 0 : Number((v * 1000n) / max) / 10)
  const { unattributed, callsMissing } = usage

  return (
    <section className="pb-card" aria-labelledby="lab-calls">
      <div className={`pb-card__header ${s.wrapHeader}`}>
        <h2 id="lab-calls" className="pb-card__title">
          Calls by provider and model
        </h2>
        {calls.length > 0 && <span className={s.muted}>All grants · bars show spend</span>}
      </div>
      {calls.length === 0 ? (
        <p className={s.muted}>
          {usage.signerProblem ? 'Calls cannot be counted right now.' : 'No paid calls yet.'}
        </p>
      ) : (
        <ul className={s.bars}>
          {calls.map((c) => (
            <li key={`${c.provider}/${c.model}`} className={s.barRow}>
              <div className={s.barHead}>
                <span className={s.barWho}>
                  <strong>{c.provider}</strong> · {c.model}
                </span>
                <span>
                  {c.calls === null
                    ? `${c.payments} ${c.payments === 1 ? 'payment' : 'payments'}`
                    : `${c.calls.toLocaleString('en-US')} ${c.calls === 1 ? 'call' : 'calls'}`}{' '}
                  · {money(c.spent)} USDC
                </span>
              </div>
              <div className={s.bar} aria-hidden="true">
                <i style={{ width: `${width(c.spent)}%` }} />
              </div>
            </li>
          ))}
        </ul>
      )}
      <p className={s.muted}>
        Counted from each grant's payments to providers, at the plan's unit prices.
        {unattributed.payments > 0 &&
          ` ${unattributed.payments} ${unattributed.payments === 1 ? 'payment' : 'payments'} (${money(unattributed.spent)} USDC) could not be matched to one provider and model.`}
        {callsMissing.length > 0 &&
          ` Not counted: spending on grant ${callsMissing.join(', ')}, whose payments could not be read.`}
      </p>
    </section>
  )
}
