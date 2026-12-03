import { Link, useParams } from 'react-router'
import { type Amount, formatAmount } from '../../shared/amount'
import { hashscanTopic, hashscanTransaction } from '../../shared/explorer'
import { QueryState } from '../../shared/QueryState'
import { formatDayTime, formatTime } from '../../shared/time'
import { toDisplayTxId } from '../../shared/txid'
import { Chip } from '../../shared/ui/Chip'
import { EnsName } from '../../shared/ui/EnsName'
import { ExtLink } from '../../shared/ui/ExtLink'
import { HashId } from '../../shared/ui/HashId'
import { Page } from '../../shared/ui/Page'
import type { Decision } from './api'
import { CheckList } from './CheckList'
import s from './DecisionPage.module.css'
import { ACTION_LABELS, formatBps, ruleLabel, shortfallPercent } from './format'
import l from './layout.module.css'
import { isNotFound, useDecision } from './queries'

const donorLink = (ensName: string) => `/donor?donor=${encodeURIComponent(ensName)}`

const isSwap = (d: Decision) => d.action === 'swap_full' || d.action === 'swap_part'

function title(d: Decision) {
  if (isSwap(d)) return `Swap ${formatAmount(d.amount)} to USDC`
  return d.action === 'wait' ? 'Wait before swapping' : 'Skip the swap'
}

/** Expected output less the slippage limit, rounded down. */
const minimumOut = (expected: Amount, bps: number): Amount => ({
  ...expected,
  value: (expected.value * BigInt(10_000 - bps)) / 10_000n,
})

function StatusChip({ d }: { d: Decision }) {
  if (d.verdict === 'rejected') return <Chip status="rejected" />
  if (d.swap) return <Chip tone="success">Executed</Chip>
  return <Chip status="approved" />
}

export function DecisionPage() {
  const { decisionId = '' } = useParams()
  const query = useDecision(decisionId)
  // Only an initial miss replaces the page; a failed refresh keeps the record on screen.
  const notFound = isNotFound(query.error) && query.data === undefined

  return (
    <Page className={s.page}>
      {notFound ? (
        <header className={s.header}>
          <h1 className="pb-title">Decision not found</h1>
          <p className={s.meta}>
            The indexer has no treasury decision with the ID{' '}
            <span className="pb-hash">{decisionId}</span>.
          </p>
        </header>
      ) : (
        <QueryState query={query}>{(d) => <DecisionView d={d} />}</QueryState>
      )}
    </Page>
  )
}

function DecisionView({ d }: { d: Decision }) {
  const failed = d.failedRule ? d.rules.find((r) => r.rule === d.failedRule) : undefined

  return (
    <>
      <header className={s.header}>
        <nav aria-label="Breadcrumb" className={s.crumbs}>
          <ol>
            <li>
              <Link to={donorLink(d.donor)}>Donor</Link>
            </li>
            <li>Decisions</li>
            <li aria-current="page">
              <span className="pb-hash">{d.decisionId}</span>
            </li>
          </ol>
        </nav>
        <h1 className="pb-title">{title(d)}</h1>
        <div className={s.meta}>
          <StatusChip d={d} />
          <span>Proposed {formatDayTime(d.proposedAt)} by the agent of</span>
          <EnsName name={d.donor} to={donorLink(d.donor)} />
        </div>
      </header>

      <div className={l.cols}>
        <div className={l.main}>
          <section className="pb-card" aria-labelledby="proposal">
            <h2 id="proposal" className="pb-card__title">
              Proposal
            </h2>
            <dl className={l.rows}>
              <div>
                <dt>Action</dt>
                <dd>{ACTION_LABELS[d.action]}</dd>
              </div>
              <div>
                <dt>Amount</dt>
                <dd>{formatAmount(d.amount)}</dd>
              </div>
              <div>
                <dt>Quote</dt>
                <dd>
                  1 HBAR = {d.quote.usdcPerHbar} USDC
                  <span className={s.sub}>
                    {d.quote.venue}, {formatTime(d.quote.quotedAt, true)}
                  </span>
                </dd>
              </div>
              <div>
                <dt>Expected</dt>
                <dd>{formatAmount(d.quote.expectedOut)}</dd>
              </div>
              <div>
                <dt>Slippage limit</dt>
                <dd>
                  {formatBps(d.slippageLimitBps)}, so at least{' '}
                  {formatAmount(
                    d.swap?.minOut ?? minimumOut(d.quote.expectedOut, d.slippageLimitBps),
                  )}
                </dd>
              </div>
            </dl>
          </section>

          <section className="pb-card" aria-labelledby="reason">
            <h2 id="reason" className="pb-card__title">
              Reason
            </h2>
            <p className={s.reason}>{d.reason}</p>
            {d.grantId && (
              <Link className={s.link} to={`${donorLink(d.donor)}#grant-${d.grantId}`}>
                See the five checks for grant {d.grantId}
              </Link>
            )}
          </section>

          <section className="pb-card" aria-labelledby="verdict">
            <div className="pb-card__header">
              <h2 id="verdict" className="pb-card__title">
                Verdict
              </h2>
              <Chip status={d.verdict} />
            </div>
            {d.verdict === 'rejected' && (
              <p className={s.failed}>
                Failed rule: <strong>{ruleLabel(d.failedRule ?? 'not recorded')}</strong>
                {d.failedRule && <span className={s.failedKey}> {d.failedRule}</span>}
                {failed?.detail ? `. ${failed.detail}` : ''}
              </p>
            )}
            <CheckList
              label="Policy rules"
              checks={d.rules}
              keyOf={(r) => r.rule}
              title={(r) => (
                <>
                  {ruleLabel(r.rule)} <span className={s.ruleKey}>{r.rule}</span>
                </>
              )}
            />
          </section>

          <section className="pb-card" aria-labelledby="result">
            <h2 id="result" className="pb-card__title">
              Result
            </h2>
            {d.swap ? (
              <dl className={l.rows}>
                <div>
                  <dt>Sent</dt>
                  <dd>{formatAmount(d.swap.hbarIn)}</dd>
                </div>
                <div>
                  <dt>Received</dt>
                  <dd className={s.strong}>{formatAmount(d.swap.usdcOut)}</dd>
                </div>
                <div>
                  <dt>Below the quote</dt>
                  <dd>{shortfallPercent(d.quote.expectedOut.value, d.swap.usdcOut.value)}</dd>
                </div>
                <div>
                  <dt>Executed</dt>
                  <dd>{formatDayTime(d.swap.executedAt, true)}</dd>
                </div>
              </dl>
            ) : (
              <p className={s.note}>
                {d.verdict === 'rejected'
                  ? `Nothing was swapped. The ${formatAmount(d.amount)} stay in the agent account.`
                  : isSwap(d)
                    ? 'The swap is approved. Its result appears here once the agent records it.'
                    : 'No swap was proposed.'}
              </p>
            )}
            <dl className="pb-facts">
              <div className="pb-facts__wide">
                <dt>Decision record</dt>
                <dd>
                  <span className="pb-hash">
                    topic {d.record.topicId} · sequence {d.record.sequence}
                  </span>
                  <ExtLink href={hashscanTopic(d.record.topicId)}>HCS record on HashScan</ExtLink>
                </dd>
              </div>
              {d.swap && (
                <div className="pb-facts__wide">
                  <dt>Swap transaction</dt>
                  <dd>
                    <HashId value={toDisplayTxId(d.swap.txId)} label="swap transaction ID" />
                    <ExtLink href={hashscanTransaction(d.swap.txId)}>View on HashScan</ExtLink>
                  </dd>
                </div>
              )}
            </dl>
          </section>
        </div>

        <aside className={l.side} aria-label="Record details">
          <section className="pb-card" aria-labelledby="inputs">
            <h2 id="inputs" className="pb-card__title">
              Record inputs
            </h2>
            <p className={`${s.note} ${s.muted}`}>
              The hashes tie this decision to the donor's mandate and to the inputs the agent saw.
            </p>
            <dl className="pb-facts">
              <div className="pb-facts__wide">
                <dt>Donor</dt>
                <dd>
                  <EnsName name={d.donor} to={donorLink(d.donor)} />
                </dd>
              </div>
              <div className="pb-facts__wide">
                <dt>Policy hash</dt>
                <dd>
                  <HashId value={d.policyHash} label="policy hash" />
                </dd>
              </div>
              <div className="pb-facts__wide">
                <dt>Inputs hash</dt>
                <dd>
                  <HashId value={d.inputsHash} label="inputs hash" />
                </dd>
              </div>
            </dl>
          </section>
        </aside>
      </div>
    </>
  )
}
