import type { ReactNode } from 'react'
import { Link } from 'react-router'
import { formatAmount, formatMoney } from '../../shared/amount'
import { hashscanAccount } from '../../shared/explorer'
import { formatDay } from '../../shared/time'
import { Chip } from '../../shared/ui/Chip'
import { EnsName } from '../../shared/ui/EnsName'
import { ArrowRight, ArrowUpRight, Download } from '../../shared/ui/icons'
import type { GrantSummary } from './api'
import { formatCount, formatFileOr, fundingPassed, percent, safeHref } from './format'

export const grantPath = (id: string) => `/grants/${encodeURIComponent(id)}`
export const labPath = (ensName: string) => `/labs/${encodeURIComponent(ensName)}`

function when(g: GrantSummary): string {
  switch (g.status) {
    case 'open':
      return fundingPassed(g)
        ? `Funding closed ${formatDay(g.fundingDeadline)} · settling`
        : `Raising funds · closes ${formatDay(g.fundingDeadline)}`
    case 'active':
      return `Spending · ends ${formatDay(g.spendingDeadline)}`
    case 'closed':
      return `Closed ${formatDay(g.closedAt ?? g.spendingDeadline)}`
    case 'expired':
      return `Expired ${formatDay(g.closedAt ?? g.fundingDeadline)} · funding fell short`
  }
}

function progress(g: GrantSummary): { fill: number; label: string; detail: string } {
  if (g.status === 'open') {
    const donors = `${g.donors} ${g.donors === 1 ? 'donor' : 'donors'}`
    return {
      fill: percent(g.raised.value, g.budget.value),
      label: `${formatAmount(g.raised)} raised`,
      detail: `of ${formatMoney(g.budget)} · ${donors}`,
    }
  }
  if (g.status === 'active') {
    return {
      fill: percent(g.spent.value, g.budget.value),
      label: `${formatAmount(g.spent)} spent`,
      detail: `of ${formatMoney(g.budget)}`,
    }
  }
  return {
    fill: percent(g.spent.value, g.raised.value),
    label: `${formatAmount(g.spent)} spent`,
    detail: `${formatMoney(g.refunded)} refunded`,
  }
}

/** Second row and call to action depend on where the grant is in its life. */
function next(g: GrantSummary): {
  row: { label: string; value: ReactNode }
  cta: { to: string; label: string }
} {
  const path = grantPath(g.id)
  if (g.status === 'open') {
    return {
      row: {
        label: 'Grant account',
        value: (
          <a href={hashscanAccount(g.grantAccount)} target="_blank" rel="noreferrer">
            {g.grantAccount} <ArrowUpRight />
            <span className="pb-visually-hidden"> (HashScan, opens in a new tab)</span>
          </a>
        ),
      },
      cta: { to: `${path}#plan`, label: 'See the plan' },
    }
  }
  if (g.status === 'active') {
    return {
      row: {
        label: 'Payments',
        value: (
          <Link to={`${path}#payments`}>
            {formatCount(g.matchedPayments)} matched <ArrowRight />
          </Link>
        ),
      },
      cta: { to: `${path}#payments`, label: 'Follow the spending' },
    }
  }
  const reportHref = g.report && safeHref(g.report.url)
  return {
    row: g.report
      ? {
          label: 'Report',
          value: reportHref ? (
            <a href={reportHref} target="_blank" rel="noreferrer">
              {capitalise(formatFileOr(g.report.mediaType, g.report.sizeBytes))} <Download />
            </a>
          ) : (
            <span>Published, link not http(s)</span>
          ),
        }
      : { label: 'Report', value: <span>Not published yet</span> },
    cta: g.report
      ? { to: `${path}#report`, label: 'Read the report' }
      : { to: `${path}#payments`, label: 'See the spending' },
  }
}

const capitalise = (t: string) => t.charAt(0).toUpperCase() + t.slice(1)

export function GrantCard({ grant: g }: { grant: GrantSummary }) {
  const p = progress(g)
  const { row, cta } = next(g)
  const titleId = `grant-${g.id}-title`
  return (
    <article className="pb-grant" data-state={g.status} aria-labelledby={titleId}>
      <p className="pb-grant__meta">
        {fundingPassed(g) ? <Chip tone="neutral">Funding closed</Chip> : <Chip status={g.status} />}
        {g.sample && <span className="pb-sample">Sample</span>}
        {g.field && <span>{g.field}</span>}
        {g.warnings && g.warnings.length > 0 && <Chip tone="warning">Check the ledger</Chip>}
        <span className="pb-grant__when">{when(g)}</span>
      </p>
      <h2 className="pb-grant__title" id={titleId}>
        <Link to={grantPath(g.id)}>{g.title}</Link>
      </h2>
      <p className="pb-grant__body">{g.summary}</p>
      <div className="pb-progress">
        <div className="pb-progress__track" aria-hidden="true">
          <div className="pb-progress__fill" style={{ width: `${p.fill}%` }} />
        </div>
        <div className="pb-progress__labels">
          <strong>{p.label}</strong>
          <span>{p.detail}</span>
        </div>
      </div>
      <ul className="pb-grant__rows">
        <li className="pb-grant__row">
          <span>Lab</span>
          <span className="pb-grant__links">
            <EnsName name={g.lab.ensName} to={labPath(g.lab.ensName)} />
          </span>
        </li>
        <li className="pb-grant__row">
          <span>{row.label}</span>
          <span className="pb-grant__links">{row.value}</span>
        </li>
      </ul>
      <Link className="pb-btn pb-btn--secondary pb-btn--block pb-grant__cta" to={cta.to}>
        {cta.label}
        <ArrowRight />
      </Link>
    </article>
  )
}
