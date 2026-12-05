import { Link, useParams } from 'react-router'
import type { Amount } from '../../shared/amount'
import { formatMoney } from '../../shared/amount'
import { hashscanAccount } from '../../shared/explorer'
import { QueryState } from '../../shared/QueryState'
import { formatDay } from '../../shared/time'
import { Chip } from '../../shared/ui/Chip'
import { EnsName } from '../../shared/ui/EnsName'
import { ExtLink } from '../../shared/ui/ExtLink'
import { HashId } from '../../shared/ui/HashId'
import { Page } from '../../shared/ui/Page'
import type { LabUsage, LabUsageCalls, LabUsageGrant } from './api'
import s from './LabUsage.module.css'
import { useLabUsage } from './queries'

const STATUS_ORDER = ['open', 'active', 'closed', 'expired'] as const

export function LabUsagePage() {
  const { ensName = '' } = useParams()
  const query = useLabUsage(ensName)

  // The usage endpoint is a draft the indexer does not serve yet. Until it does, a missing
  // endpoint (404), a network error or an unexpected shape reads as "not available yet", with a
  // way to this lab's grants, which the grant list reads live from HCS.
  if (query.isError && query.data === undefined) return <UsagePending ensName={ensName} />

  return (
    <Page>
      <QueryState query={query}>{(usage) => <Usage usage={usage} />}</QueryState>
    </Page>
  )
}

function UsagePending({ ensName }: { ensName: string }) {
  return (
    <Page>
      <header className={s.intro}>
        <span className={s.ens}>
          <EnsName name={ensName} unresolved />
        </span>
        <h1 className="pb-title">Lab usage</h1>
        <p className={s.lede}>
          Lab usage appears here once the indexer serves it. Meanwhile, see this lab's grants.
        </p>
        <div className={s.meta}>
          <Link to={`/?q=${encodeURIComponent(ensName)}`}>This lab's grants</Link>
          <Link to="/payments">All payments</Link>
        </div>
      </header>
    </Page>
  )
}

function host(url: string) {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

function Usage({ usage }: { usage: LabUsage }) {
  const { lab, totals, grants, calls } = usage
  const counts = STATUS_ORDER.map(
    (status) => [status, grants.filter((g) => g.status === status).length] as const,
  ).filter(([, n]) => n > 0)

  return (
    <>
      <header className={s.intro}>
        <span className={s.ens}>
          <EnsName name={lab.ensName} />
        </span>
        <h1 className="pb-title">{lab.name}</h1>
        {lab.description && <p className={s.lede}>{lab.description}</p>}
        <div className={s.meta}>
          <span className={s.metaItem}>
            Agent account <HashId value={lab.account} label="agent account ID" />
            <ExtLink href={hashscanAccount(lab.account)}>
              <span className="pb-visually-hidden">Agent account on </span>HashScan
            </ExtLink>
          </span>
          {lab.website && <ExtLink href={lab.website}>{host(lab.website)}</ExtLink>}
          {lab.nameIssuedAt && <span>Name issued {formatDay(lab.nameIssuedAt)}</span>}
        </div>
      </header>

      <dl className={s.stats}>
        <div className={s.stat}>
          <dt className="pb-eyebrow">Grants</dt>
          <dd>
            {grants.length}{' '}
            {counts.length > 0 && (
              <small>{counts.map(([st, n]) => `${n} ${st}`).join(' · ')}</small>
            )}
          </dd>
        </div>
        <Stat label="Reserved" amount={totals.reserved} />
        <Stat label="Spent" amount={totals.spent} />
        <Stat label="Refunded" amount={totals.refunded} />
      </dl>

      <GrantsTable grants={grants} />
      <CallsCard calls={calls} grants={grants} reserved={totals.reserved} />
    </>
  )
}

function Stat({ label, amount }: { label: string; amount: Amount }) {
  return (
    <div className={s.stat}>
      <dt className="pb-eyebrow">{label}</dt>
      <dd>
        {formatMoney(amount)} <small>{amount.symbol}</small>
      </dd>
    </div>
  )
}

function grantNote(g: LabUsageGrant) {
  switch (g.status) {
    case 'open':
      return `${formatMoney(g.raised)} of ${formatMoney(g.budget)} ${g.budget.symbol} raised, funding closes ${formatDay(g.fundingDeadline)}`
    case 'active':
      return `Spending closes ${formatDay(g.spendingDeadline)}`
    case 'closed':
      return g.reportPublishedAt ? `Report published ${formatDay(g.reportPublishedAt)}` : 'Closed'
    case 'expired':
      return 'Funding fell short by the deadline. Contributions go back to donors.'
  }
}

function GrantsTable({ grants }: { grants: LabUsageGrant[] }) {
  const symbol = grants[0]?.budget.symbol ?? 'USDC'
  return (
    <section className="pb-card" aria-labelledby="lab-grants">
      <h2 id="lab-grants" className="pb-card__title">
        Grants
      </h2>
      {grants.length === 0 ? (
        <p className={s.muted}>This lab hasn't published a grant yet.</p>
      ) : (
        // biome-ignore lint/a11y/noNoninteractiveTabindex: the table scrolls sideways on phones; keyboard users need to reach it
        <section className={s.tableBox} tabIndex={0} aria-labelledby="lab-grants">
          <table className={s.table}>
            <caption className="pb-visually-hidden">Grants, amounts in {symbol}</caption>
            <thead>
              <tr>
                <th scope="col">Grant</th>
                <th scope="col">Status</th>
                <th scope="col" className={s.r}>
                  Budget
                </th>
                <th scope="col" className={s.r}>
                  Reserved
                </th>
                <th scope="col" className={s.r}>
                  Spent
                </th>
                <th scope="col" className={s.r}>
                  Refunded
                </th>
              </tr>
            </thead>
            <tbody>
              {grants.map((g) => (
                <tr key={g.id}>
                  <td>
                    <Link to={`/grants/${encodeURIComponent(g.id)}`}>
                      {g.id} · {g.title}
                    </Link>
                    <br />
                    <span className={s.muted}>{grantNote(g)}</span>
                  </td>
                  <td>
                    <Chip status={g.status} />
                  </td>
                  <td className={s.r}>{formatMoney(g.budget)}</td>
                  <td className={s.r}>{formatMoney(g.reserved)}</td>
                  <td className={s.r}>{formatMoney(g.spent)}</td>
                  <td className={s.r}>{formatMoney(g.refunded)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </section>
  )
}

function CallsCard({
  calls,
  grants,
  reserved,
}: {
  calls: LabUsageCalls[]
  grants: LabUsageGrant[]
  reserved: Amount
}) {
  let max = 0n
  for (const c of calls) if (c.spent.value > max) max = c.spent.value
  const width = (v: bigint) => (max === 0n ? 0 : Number((v * 1000n) / max) / 10)
  const reservedIn = grants.filter((g) => g.reserved.value > 0n).map((g) => g.id)

  return (
    <section className="pb-card" aria-labelledby="lab-calls">
      <div className={`pb-card__header ${s.wrapHeader}`}>
        <h2 id="lab-calls" className="pb-card__title">
          Calls by provider and model
        </h2>
        {calls.length > 0 && <span className={s.muted}>All grants · bar length is spend</span>}
      </div>
      {calls.length === 0 ? (
        <p className={s.muted}>No paid calls yet.</p>
      ) : (
        <ul className={s.bars}>
          {calls.map((c) => (
            <li key={`${c.provider.ensName}/${c.model}`} className={s.barRow}>
              <div className={s.barHead}>
                <span className={s.barWho}>
                  <strong>{c.provider.ensName}</strong> · {c.model}
                </span>
                <span>
                  {c.calls.toLocaleString('en-US')} calls · {formatMoney(c.spent)} {c.spent.symbol}
                </span>
              </div>
              <div className={s.bar} aria-hidden="true">
                <i style={{ width: `${width(c.spent.value)}%` }} />
              </div>
            </li>
          ))}
        </ul>
      )}
      <p className={s.muted}>
        Totals come from settled payments.
        {reserved.value > 0n &&
          ` ${formatMoney(reserved)} ${reserved.symbol} reserved for grant ${reservedIn.join(', ')} is not counted until it settles.`}
      </p>
    </section>
  )
}
