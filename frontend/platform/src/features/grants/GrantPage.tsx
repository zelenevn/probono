import { useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { Link, useLocation, useParams } from 'react-router'
import { formatAmount, formatMoney } from '../../shared/amount'
import {
  ensExplorerName,
  hashscanAccount,
  hashscanAtTimestamp,
  hashscanTopic,
  hashscanTransaction,
} from '../../shared/explorer'
import { QueryState } from '../../shared/QueryState'
import { usePageMeta } from '../../shared/seo/pageMeta'
import { formatDay, formatDayTime, formatTime } from '../../shared/time'
import { toDisplayTxId } from '../../shared/txid'
import { Chip } from '../../shared/ui/Chip'
import { EnsName } from '../../shared/ui/EnsName'
import { ExtLink } from '../../shared/ui/ExtLink'
import { HashId } from '../../shared/ui/HashId'
import { Page } from '../../shared/ui/Page'
import { FundGrant } from '../funding/FundGrant'
import type { GrantDetail, Payment } from './api'
import {
  formatCount,
  formatFileOr,
  formatUnitPrice,
  fundingPassed,
  percent,
  safeHref,
  sum,
} from './format'
import { labPath } from './GrantCard'
import s from './GrantPage.module.css'
import { isNotFound, useGrant } from './queries'
import { ReportHashCheck } from './ReportHashCheck'
import { readSpec, type SpecBlock, specBlocks } from './spec'

const PAYMENTS_SHOWN = 5
const DONORS_SHOWN = 5

const providerPath = (name: string) => `/providers?q=${encodeURIComponent(name)}`

export function GrantPage() {
  const { grantId = '' } = useParams()
  const query = useGrant(grantId)
  const { pathname } = useLocation()
  useScrollToHash(query.data !== undefined)
  // Not found only on an initial miss; a failed refresh keeps the last grant on screen.
  const missing = query.data === undefined && isNotFound(query.error)
  usePageMeta(
    missing
      ? { title: 'Grant not found', index: false }
      : query.data
        ? { title: query.data.title, description: grantDescription(query.data) }
        : null,
    pathname,
  )

  if (missing) {
    return (
      <Page>
        <GrantNotFound grantId={grantId} />
      </Page>
    )
  }

  return (
    <Page>
      <QueryState query={query}>{(grant) => <Grant grant={grant} />}</QueryState>
    </Page>
  )
}

/** The task when the grant states one, else what it is and who runs it. */
function grantDescription(g: GrantDetail): string {
  if (g.task) return g.task
  return `${g.title}: a research grant by ${g.lab.ensName} on Probono. Every gift, payment and report is public on Hedera.`
}

function GrantNotFound({ grantId }: { grantId: string }) {
  return (
    <div className={s.head}>
      <nav aria-label="Breadcrumb" className={s.crumbs}>
        <Link to="/">Grants</Link> / <span aria-current="page">{grantId}</span>
      </nav>
      <h1 className="pb-title">Grant not found</h1>
      <p className={s.body}>
        No grant has the ID {grantId}. Check the link, or <Link to="/">browse all grants</Link>.
      </p>
    </div>
  )
}

/** List cards link to #plan, #payments and #report; scroll there once the data has rendered. */
function useScrollToHash(ready: boolean) {
  const { hash } = useLocation()
  useEffect(() => {
    if (!ready || !hash) return
    document.getElementById(decodeURIComponent(hash.slice(1)))?.scrollIntoView()
  }, [ready, hash])
}

function Grant({ grant: g }: { grant: GrantDetail }) {
  return (
    <>
      <Header grant={g} />
      <Notices grant={g} />
      <FundGrant grant={g} />
      <div className={s.cols}>
        <div className={s.main}>
          <Task grant={g} />
          <Plan grant={g} />
          <Payments grant={g} />
          <Report grant={g} />
        </div>
        <aside className={s.side} aria-label="Money and deadlines">
          <Budget grant={g} />
          <Deadlines grant={g} />
          {g.refund && <Refund grant={g} refund={g.refund} />}
          <Contributions grant={g} />
          {g.records && g.records.length > 0 && <Records records={g.records} />}
        </aside>
      </div>
    </>
  )
}

function Header({ grant: g }: { grant: GrantDetail }) {
  const finished = g.status === 'closed' || g.status === 'expired'
  const steps: [string, string][] = [['Open', g.openedAt]]
  if (g.activatedAt) steps.push(['Active', g.activatedAt])
  if (finished && g.closedAt) steps.push([g.status === 'closed' ? 'Closed' : 'Expired', g.closedAt])

  return (
    <div className={s.head}>
      <nav aria-label="Breadcrumb" className={s.crumbs}>
        <Link to="/">Grants</Link> / <span aria-current="page">{g.id}</span>
      </nav>
      <h1 className="pb-title">{g.title}</h1>
      <div className={s.metaRow}>
        {fundingPassed(g) ? <Chip tone="neutral">Funding closed</Chip> : <Chip status={g.status} />}
        {g.sample && <span className="pb-sample">Sample</span>}
        {g.verification?.verified === false && <Chip tone="warning">Unverified</Chip>}
        <span>
          {steps.map(([label, at], i) => (
            <span key={label}>
              {i > 0 && ' → '}
              {label} {i === steps.length - 1 ? formatDayTime(at) : formatDay(at)}
            </span>
          ))}
        </span>
      </div>
      <div className={`${s.metaRow} ${s.metaRowWide}`}>
        <span className={s.labelled}>
          Lab <EnsName name={g.lab.ensName} to={labPath(g.lab.ensName)} />
        </span>
        <span className={s.labelled}>
          Grant account <HashId value={g.grantAccount} label="grant account ID" />
        </span>
      </div>
    </div>
  )
}

function Task({ grant: g }: { grant: GrantDetail }) {
  return (
    <section className="pb-card" aria-labelledby="task">
      <h2 id="task" className="pb-card__title">
        Task
      </h2>
      {g.task !== null && <p className={s.taskText}>{g.task}</p>}
      {g.spec && <Spec spec={g.spec} request={g.records?.find((r) => r.label === 'Request')} />}
      {g.inputs.length > 0 && (
        <p className={s.note}>
          Inputs:{' '}
          {g.inputs.map((input, i) => (
            <span key={input.name}>
              {i > 0 && (i === g.inputs.length - 1 ? ' and ' : ', ')}
              <span className={s.file}>{input.name}</span> ({formatCount(input.rows)} rows)
            </span>
          ))}
          {g.inputs.length === 1
            ? ', public in the grant record.'
            : `, ${g.inputs.length === 2 ? 'both' : 'all'} public in the grant record.`}
        </p>
      )}
    </section>
  )
}

function Plan({ grant: g }: { grant: GrantDetail }) {
  const { plan } = g
  return (
    <section className="pb-card" aria-labelledby="plan">
      <div className="pb-card__header">
        <h2 id="plan" className="pb-card__title">
          Plan
        </h2>
        <span className={s.note}>Published {formatDayTime(plan.publishedAt)}</span>
      </div>
      {plan.lines.length === 0 ? (
        <p className={s.note}>The lab's agent hasn't broken the budget down by provider yet.</p>
      ) : (
        <div className={s.tblBox}>
          <table className={s.tbl}>
            <thead>
              <tr>
                <th scope="col">Provider</th>
                <th scope="col">Model</th>
                <th scope="col" className={s.r}>
                  Unit price
                </th>
                <th scope="col" className={s.r}>
                  Calls
                </th>
                <th scope="col" className={s.r}>
                  Subtotal
                </th>
              </tr>
            </thead>
            <tbody>
              {plan.lines.map((line) => (
                <tr key={`${line.provider.ensName}/${line.model}`}>
                  <td className={s.provider}>
                    <PlanProvider provider={line.provider} />
                  </td>
                  <td>{line.model}</td>
                  <td className={s.r}>{formatUnitPrice(line.unitPrice)}</td>
                  <td className={s.r}>{formatCount(line.calls)}</td>
                  <td className={s.r}>{formatMoney(line.subtotal)}</td>
                </tr>
              ))}
              {plan.reserve.value !== 0n && (
                <tr>
                  <th scope="row" colSpan={4} className={s.rowMuted}>
                    Reserve for price changes
                  </th>
                  <td className={s.r}>{formatMoney(plan.reserve)}</td>
                </tr>
              )}
              <tr className={s.total}>
                <th scope="row" colSpan={4}>
                  Budget
                </th>
                <td className={s.r}>{formatAmount(g.budget)}</td>
              </tr>
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}

function Payments({ grant: g }: { grant: GrantDetail }) {
  const [showAll, setShowAll] = useState(false)
  const c = g.paymentCounts
  const visible = showAll ? g.payments : g.payments.slice(0, PAYMENTS_SHOWN)
  const hidden = g.payments.length - visible.length
  const tally = [
    `${formatCount(c.total)} ${c.total === 1 ? 'payment' : 'payments'}`,
    c.matched && `${formatCount(c.matched)} matched`,
    c.settled && `${formatCount(c.settled)} settled`,
    c.authorised && `${formatCount(c.authorised)} reserved`,
    c.unmatched && `${formatCount(c.unmatched)} unmatched`,
    c.expired && `${formatCount(c.expired)} expired`,
    `updated ${formatDayTime(g.indexedAt)}`,
  ].filter(Boolean)

  return (
    <section className={s.stack} aria-labelledby="payments">
      <div className={s.sectionHead}>
        <h2 id="payments" className="pb-card__title">
          Payments
        </h2>
        <span className={s.note}>
          {tally.join(' · ')}
          {!g.sample && (
            <>
              {' · '}
              <Link to={`/payments?grant=${encodeURIComponent(g.id)}`}>On the payments page</Link>
            </>
          )}
        </span>
      </div>
      {c.total === 0 ? (
        <p className={s.note}>
          {g.status === 'open'
            ? 'Spending starts once the grant is fully funded. Every payment will appear here with its HashScan link.'
            : 'No provider payments from the grant account.'}
        </p>
      ) : (
        visible.length > 0 && (
          <ul className={`pb-payments ${s.payments}`}>
            {visible.map((p, i) => (
              // Keyed by transaction ID so polling updates the same row.
              <li key={p.txId}>
                <PaymentRow payment={p} open={i === 0} />
              </li>
            ))}
          </ul>
        )
      )}
      {hidden > 0 && (
        <button
          type="button"
          className={`pb-btn pb-btn--ghost ${s.startButton}`}
          onClick={() => setShowAll(true)}
        >
          Show {hidden} more {hidden === 1 ? 'payment' : 'payments'}
        </button>
      )}
      {visible.length < c.total && (
        <p className={s.note}>
          Showing {visible.length === 0 ? '' : 'the latest '}
          {formatCount(visible.length)} of {formatCount(c.total)} payments.
        </p>
      )}
    </section>
  )
}

/**
 * An HCS message: its number, and a link to its topic on HashScan. HashScan has no verified
 * per-message permalink yet, so the number is what finds the message on the topic page.
 */
function HcsRecord({ message }: { message: { topicId: string; sequence: number } }) {
  return (
    <>
      <span className="pb-hash">message #{message.sequence}</span>
      <ExtLink href={hashscanTopic(message.topicId)}>View on HashScan</ExtLink>
    </>
  )
}

const shortHash = (h: string) => (h.length > 20 ? `${h.slice(0, 8)}…${h.slice(-8)}` : h)

function PaymentRow({ payment: p, open }: { payment: Payment; open?: boolean }) {
  const reservedOnly = p.status === 'authorised' || p.status === 'expired'
  const displayTx = toDisplayTxId(p.txId)
  return (
    <details className="pb-payment" open={open}>
      <summary>
        <span className="pb-payment__who">{p.provider.ensName}</span>
        <span className="pb-payment__meta">
          {p.model ?? 'Model not reported'}
          {p.calls !== null && ` · ${formatCount(p.calls)} ${p.calls === 1 ? 'call' : 'calls'}`} ·{' '}
          {reservedOnly ? 'reserved ' : ''}
          {formatDayTime(p.createdAt)}
        </span>
        <span className="pb-payment__amount">
          {formatMoney(p.amount)} <small>{p.amount.symbol}</small>
        </span>
        <span className="pb-payment__status">
          <Chip status={p.status} />
        </span>
        <svg className="pb-payment__chevron" viewBox="0 0 16 16" aria-hidden="true">
          <path
            d="M4 6l4 4 4-4"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </summary>
      <div className="pb-payment__body">
        <dl className="pb-facts">
          <div className="pb-facts__wide">
            <dt>Transaction ID</dt>
            <dd>
              <HashId value={displayTx} label="transaction ID" />
              <ExtLink href={hashscanTransaction(p.txId)}>View on HashScan</ExtLink>
            </dd>
          </div>
          <div>
            <dt>Provider at payment time</dt>
            <dd>
              <EnsName name={p.provider.ensName} to={providerPath(p.provider.ensName)} />
            </dd>
          </div>
          <div>
            <dt>Hedera account</dt>
            <dd>
              <span className="pb-hash">{p.provider.account}</span>
            </dd>
          </div>
          <div>
            <dt>Unit price</dt>
            <dd className="pb-numeric">
              {p.unitPrice
                ? `${formatUnitPrice(p.unitPrice)} ${p.unitPrice.symbol} per call`
                : 'Not in the plan'}
            </dd>
          </div>
          <div className="pb-facts__wide">
            <dt>Receipt</dt>
            <dd>
              {p.receipt.state === 'recorded' ? (
                <>
                  {p.receipt.sha256 && (
                    <span className="pb-hash" title={p.receipt.sha256}>
                      sha256:{shortHash(p.receipt.sha256)}
                    </span>
                  )}
                  {p.receipt.hcs && <HcsRecord message={p.receipt.hcs} />}
                </>
              ) : p.receipt.state === 'pending' ? (
                "Waiting for the provider's receipt"
              ) : (
                <strong className={s.unmatched}>
                  No receipt. The provider was paid but has not proved the call.
                </strong>
              )}
            </dd>
          </div>
        </dl>
      </div>
    </details>
  )
}

function Report({ grant: g }: { grant: GrantDetail }) {
  const r = g.report
  const href = r && safeHref(r.url)
  const file = r && formatFileOr(r.mediaType, r.sizeBytes)
  return (
    <section id="report" className={`pb-card ${s.report}`} aria-labelledby="report-title">
      <div className="pb-card__header">
        <h2 id="report-title" className="pb-card__title">
          Final report
        </h2>
        {r && <span className={s.note}>Published {formatDayTime(r.publishedAt)}</span>}
      </div>
      {r ? (
        <>
          {r.title !== null && <p className={s.reportTitle}>{r.title}</p>}
          {r.abstract !== null && <p className={s.abstract}>{r.abstract}</p>}
          {r.title === null && (
            <p className={s.body}>
              The lab published its report: <span className={s.file}>{r.url}</span>
            </p>
          )}
          <div className={s.hashBlock}>
            <p className="pb-eyebrow">SHA-256 of the report file</p>
            <HashId value={r.sha256} label="report hash" wrap />
          </div>
          <div className={s.actions}>
            {href ? (
              <a className="pb-btn pb-btn--primary" href={href} target="_blank" rel="noreferrer">
                {r.mediaType ? `Open report (${file})` : 'Open report'}
              </a>
            ) : (
              <span className={s.note}>
                The report link is not a web address, so it is not linked.
              </span>
            )}
            {href && <ReportHashCheck url={href} sha256={r.sha256} />}
            {r.hcs && (
              <span className={s.hcs}>
                Recorded on Hedera <HcsRecord message={r.hcs} />
              </span>
            )}
          </div>
        </>
      ) : (
        <p className={s.note}>
          The lab hasn't published its report yet. It appears here with its SHA-256 hash.
        </p>
      )}
    </section>
  )
}

function Budget({ grant: g }: { grant: GrantDetail }) {
  const base = g.raised.value > 0n ? g.raised.value : g.budget.value
  const raisedDetail =
    g.status === 'open'
      ? `of ${formatMoney(g.budget)} · ${g.donors} ${g.donors === 1 ? 'donor' : 'donors'}`
      : `${g.donors} ${g.donors === 1 ? 'donor' : 'donors'}`
  const spentDetail =
    g.refunded.value > 0n
      ? `${formatMoney(g.refunded)} refunded`
      : g.reserved.value > 0n
        ? `${formatMoney(g.reserved)} reserved`
        : `of ${formatMoney(g.raised)}`
  return (
    <section className="pb-card" aria-labelledby="budget">
      <h2 id="budget" className="pb-card__title">
        Budget
      </h2>
      <div className="pb-progress">
        <div className="pb-progress__track" aria-hidden="true">
          <div
            className="pb-progress__fill"
            style={{ width: `${percent(g.raised.value, g.budget.value)}%` }}
          />
        </div>
        <div className="pb-progress__labels">
          <strong>{formatAmount(g.raised)} raised</strong>
          <span>{raisedDetail}</span>
        </div>
      </div>
      <div className="pb-progress">
        <div className="pb-progress__track" aria-hidden="true">
          <div
            className="pb-progress__fill pb-progress__fill--spent"
            style={{ width: `${percent(g.spent.value, base)}%` }}
          />
          <div
            className="pb-progress__fill pb-progress__fill--reserved"
            style={{ width: `${percent(g.reserved.value, base)}%` }}
          />
        </div>
        <div className="pb-progress__labels">
          <strong>{formatMoney(g.spent)} spent</strong>
          <span>{spentDetail}</span>
        </div>
      </div>
      <dl className={s.kvs}>
        <div className={s.kv}>
          <dt>Reserved now</dt>
          <dd>{formatAmount(g.reserved)}</dd>
        </div>
        <div className={s.kv}>
          <dt>Confirmed spending</dt>
          <dd>{formatAmount(g.spent)}</dd>
        </div>
        {g.excess && g.excess.value > 0n && (
          <div className={s.kv}>
            <dt>Above budget or late</dt>
            <dd>{formatAmount(g.excess)}</dd>
          </div>
        )}
        <div className={s.kv}>
          <dt>Refunded</dt>
          <dd>{formatAmount(g.refunded)}</dd>
        </div>
        <div className={s.kv}>
          <dt>Remaining balance</dt>
          <dd className={s.strong}>{formatAmount(g.remaining)}</dd>
        </div>
      </dl>
    </section>
  )
}

function Deadlines({ grant: g }: { grant: GrantDetail }) {
  const spendingDone = (g.status === 'closed' || g.status === 'expired') && g.closedAt
  return (
    <section className="pb-card" aria-labelledby="deadlines">
      <h2 id="deadlines" className="pb-card__title">
        Deadlines
      </h2>
      <dl className={s.kvs}>
        <div className={s.kv}>
          <dt>{g.fundingClosedAt ? 'Funding closed' : 'Funding closes'}</dt>
          <dd>{formatDayTime(g.fundingClosedAt ?? g.fundingDeadline)}</dd>
        </div>
        <div className={s.kv}>
          <dt>{spendingDone ? 'Spending closed' : 'Spending closes'}</dt>
          <dd>{formatDayTime(spendingDone || g.spendingDeadline)}</dd>
        </div>
      </dl>
    </section>
  )
}

function Refund({
  grant: g,
  refund,
}: {
  grant: GrantDetail
  refund: NonNullable<GrantDetail['refund']>
}) {
  const sent = refund.state === 'sent'
  return (
    <section className="pb-card" aria-labelledby="refund">
      <div className="pb-card__header">
        <h2 id="refund" className="pb-card__title">
          Refund
        </h2>
        <Chip tone={sent ? 'success' : 'warning'}>{sent ? 'Sent' : 'Pending'}</Chip>
      </div>
      {g.refunds ? (
        <LiveRefunds grant={g} refund={refund} refunds={g.refunds} />
      ) : (
        <p className={s.body}>
          {formatAmount(refund.amount)} {sent ? 'went back' : 'is going back'} to the donors, in
          proportion to what each gave
          {refund.sentAt ? `, ${formatDay(refund.sentAt)} at ${formatTime(refund.sentAt)}` : ''}.
        </p>
      )}
      {!g.refunds && refund.txId && (
        <>
          <span className={s.startSelf}>
            <HashId value={toDisplayTxId(refund.txId)} label="refund transaction ID" />
          </span>
          <ExtLink href={hashscanTransaction(refund.txId)} className={s.extStrong}>
            View refund on HashScan
          </ExtLink>
        </>
      )}
    </section>
  )
}

function Contributions({ grant: g }: { grant: GrantDetail }) {
  const sorted = [...g.contributions].sort((a, b) =>
    a.amount.value === b.amount.value ? 0 : a.amount.value > b.amount.value ? -1 : 1,
  )
  const top = sorted.slice(0, DONORS_SHOWN)
  const rest = sorted.slice(DONORS_SHOWN)
  const withRefunds = g.contributions.some((c) => c.refund !== null)
  const withExcess = g.contributions.some((c) => c.excess)
  const first = g.contributions[0]

  return (
    <section className="pb-card" aria-labelledby="contrib">
      <div className="pb-card__header">
        <h2 id="contrib" className="pb-card__title">
          Gifts
        </h2>
        <span className={s.note}>
          {g.donors} {g.donors === 1 ? 'donor' : 'donors'}
        </span>
      </div>
      {first === undefined ? (
        <p className={s.note}>
          No gifts yet.
          {g.status === 'open' &&
            ` Donors fund the grant by sending USDC to ${g.grantAccount} before the funding deadline.`}
        </p>
      ) : (
        <div className={s.tblBox}>
          <table className={s.tbl}>
            <thead>
              <tr>
                <th scope="col">Donor account</th>
                <th scope="col" className={s.r}>
                  Gave
                </th>
                {withExcess && (
                  <th scope="col" className={s.r}>
                    Excess
                  </th>
                )}
                {withRefunds && (
                  <th scope="col" className={s.r}>
                    Refund
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {top.map((c) => (
                <tr key={c.donor}>
                  <th scope="row" className={s.plainTh}>
                    {c.donorName && <EnsName name={c.donorName} />}
                    {c.txIds ? (
                      <ExtLink className="pb-hash" href={hashscanAccount(c.donor)}>
                        {c.donor}
                      </ExtLink>
                    ) : (
                      <span className="pb-hash">{c.donor}</span>
                    )}
                  </th>
                  <td className={s.r}>{formatMoney(c.amount)}</td>
                  {withExcess && <td className={s.r}>{c.excess ? formatMoney(c.excess) : '—'}</td>}
                  {withRefunds && <td className={s.r}>{c.refund ? formatMoney(c.refund) : '—'}</td>}
                </tr>
              ))}
              {rest.length > 0 && (
                <tr className={s.last}>
                  <th scope="row" className={`${s.plainTh} ${s.rowMuted}`}>
                    {rest.length} more {rest.length === 1 ? 'donor' : 'donors'}
                  </th>
                  <td className={s.r}>
                    {formatMoney(
                      sum(
                        rest.map((c) => c.amount),
                        first.amount,
                      ),
                    )}
                  </td>
                  {withExcess && (
                    <td className={s.r}>
                      {formatMoney(
                        sum(
                          rest.flatMap((c) => (c.excess ? [c.excess] : [])),
                          first.amount,
                        ),
                      )}
                    </td>
                  )}
                  {withRefunds && (
                    <td className={s.r}>
                      {formatMoney(
                        sum(
                          rest.flatMap((c) => (c.refund ? [c.refund] : [])),
                          first.amount,
                        ),
                      )}
                    </td>
                  )}
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}

/** Unverified request and ledger warnings, above everything else. */
function Notices({ grant: g }: { grant: GrantDetail }) {
  const unverified = g.verification?.verified === false
  const expired = g.status === 'expired'
  if (!unverified && !expired && !g.warnings?.length) return null
  return (
    <div className={s.notices}>
      {expired && (
        <div className={s.notice} role="note">
          <strong>Expired.</strong> Funding fell short of the {formatAmount(g.budget)} budget by the
          funding deadline, {formatDayTime(g.fundingDeadline)}. The grant never started, nothing can
          be spent from it, and every gift goes back to the account it came from.
        </div>
      )}
      {unverified && (
        <div className={s.notice} role="note">
          <strong>Unverified request.</strong> {g.verification?.reason}. Anyone can post a request;
          it counts as a grant only when it comes from the Hedera account in the lab's
          labs.probono.eth name. The figures below still come from the ledger.
        </div>
      )}
      {g.warnings && g.warnings.length > 0 && (
        <div className={`${s.notice} ${s.noticeDanger}`} role="alert">
          <strong>The ledger check failed.</strong>
          <ul>
            {g.warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}

type GrantRecord = NonNullable<GrantDetail['records']>[number]

/** A live grant's task: the lab's specification read here, its hash checked, and its request. */
function Spec({
  spec,
  request,
}: {
  spec: NonNullable<GrantDetail['spec']>
  request: GrantRecord | undefined
}) {
  const href = safeHref(spec.uri)
  const read = useQuery({
    queryKey: ['grant-spec', href, spec.sha256],
    queryFn: ({ signal }) => readSpec(href ?? '', spec.sha256, signal),
    enabled: href !== null,
    staleTime: Number.POSITIVE_INFINITY,
    retry: 1,
  })
  const [whole, setWhole] = useState(false)
  const blocks = read.data ? specBlocks(read.data.text) : []
  const long = (read.data?.text.length ?? 0) > 700

  return (
    <>
      {read.isPending && href !== null && (
        <p className={s.note} role="status">
          Reading the lab's specification…
        </p>
      )}
      {read.data && (
        <div className={s.specBox} data-clipped={long && !whole ? '' : undefined}>
          <SpecText blocks={blocks} />
        </div>
      )}
      {read.data && long && (
        <button
          type="button"
          className="pb-btn pb-btn--ghost pb-btn--sm"
          aria-expanded={whole}
          onClick={() => setWhole((w) => !w)}
        >
          {whole ? 'Show less' : 'Show the whole specification'}
        </button>
      )}
      {read.isError && (
        <p className={s.body}>
          The specification could not be read here ({(read.error as Error).message}). Open it
          directly:
        </p>
      )}
      <p className={s.specLinks}>
        {read.data &&
          (read.data.matches ? (
            <Chip tone="success">Matches the hash in the request</Chip>
          ) : (
            <Chip tone="danger">Does not match the hash in the request</Chip>
          ))}
        {href ? (
          <ExtLink href={href}>Specification file</ExtLink>
        ) : (
          <span className={s.file}>{spec.uri}</span>
        )}
        {request?.consensusTimestamp && (
          <ExtLink href={hashscanAtTimestamp(request.consensusTimestamp)}>
            Request transaction on HashScan
          </ExtLink>
        )}
      </p>
      <details className={s.hashDetails}>
        <summary>SHA-256 of the specification</summary>
        <HashId value={spec.sha256} label="specification hash" wrap />
      </details>
    </>
  )
}

function SpecText({ blocks }: { blocks: SpecBlock[] }) {
  return (
    <>
      {blocks.map((b, i) => {
        const key = `${b.kind}-${i}`
        if (b.kind === 'heading')
          return b.level === 1 ? (
            <h3 key={key} className={s.specTitle}>
              {b.text}
            </h3>
          ) : (
            <h4 key={key} className={s.specHeading}>
              {b.text}
            </h4>
          )
        if (b.kind === 'list')
          return (
            <ul key={key} className={s.specList}>
              {b.items.map((item, j) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: the list is static text
                <li key={j}>{item}</li>
              ))}
            </ul>
          )
        return (
          <p key={key} className={s.specPara}>
            {b.text}
          </p>
        )
      })}
    </>
  )
}

const PROVIDER_STATE: Record<string, string> = {
  active: 'Active',
  delisted: 'Delisted',
  unknown: 'Not in the provider directory',
  unresolved: 'No Hedera account in ENS',
}

function PlanProvider({
  provider,
}: {
  provider: GrantDetail['plan']['lines'][number]['provider']
}) {
  const listed = provider.status === 'active' || provider.status === 'delisted'
  return (
    <span className={s.planProvider}>
      <EnsName
        name={provider.ensName}
        to={listed || provider.status === undefined ? providerPath(provider.ensName) : undefined}
        unresolved={provider.status === 'unresolved'}
      />
      {provider.status !== undefined && (
        <span className={s.planProviderMeta}>
          {provider.account && <span className="pb-hash">{provider.account}</span>}
          {provider.status === 'delisted' ? (
            <Chip status="delisted" />
          ) : (
            <span>{PROVIDER_STATE[provider.status]}</span>
          )}
          {!listed && <ExtLink href={ensExplorerName(provider.ensName)}>ENS</ExtLink>}
        </span>
      )}
    </span>
  )
}

function LiveRefunds({
  grant: g,
  refund,
  refunds,
}: {
  grant: GrantDetail
  refund: NonNullable<GrantDetail['refund']>
  refunds: NonNullable<GrantDetail['refunds']>
}) {
  const sent = refunds.reduce((a, r) => a + r.amount.value, 0n)
  const due = refund.amount.value - sent
  return (
    <>
      <p className={s.body}>
        {due > 0n
          ? `${formatAmount({ ...refund.amount, value: due })} is due back to donors${
              g.status === 'open' || g.status === 'active'
                ? ' (money above the budget or sent after funding closed)'
                : ', everything the grant did not spend'
            }.`
          : 'Every unspent USDC has gone back to the donors.'}
        {sent > 0n && ` ${formatAmount({ ...refund.amount, value: sent })} refunded so far.`}
      </p>
      {refunds.length > 0 && (
        <ul className={s.refundList}>
          {refunds.map((r) => (
            <li key={`${r.txId}/${r.to}`}>
              <span className="pb-numeric">{formatAmount(r.amount)}</span> to{' '}
              <span className="pb-hash">{r.to}</span> · {formatDayTime(r.at)}{' '}
              <ExtLink href={hashscanTransaction(r.txId)}>HashScan</ExtLink>
            </li>
          ))}
        </ul>
      )}
    </>
  )
}

/** The HCS messages behind the grant, each with its topic and sequence number. */
function Records({ records }: { records: NonNullable<GrantDetail['records']> }) {
  return (
    <section className="pb-card" aria-labelledby="records">
      <h2 id="records" className="pb-card__title">
        Public record
      </h2>
      <dl className={s.kvs}>
        {records.map((r) => (
          <div className={s.kv} key={`${r.topicId}/${r.sequence}`}>
            <dt>
              {r.label} · {formatDayTime(r.at)}
            </dt>
            <dd className={s.recordLink}>
              <HcsRecord message={r} />
            </dd>
          </div>
        ))}
      </dl>
    </section>
  )
}
