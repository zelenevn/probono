import { Link, useParams } from 'react-router'
import { formatAmount } from '../../shared/amount'
import { hashscanAccount, hashscanTopic, hashscanTransaction } from '../../shared/explorer'
import { QueryState } from '../../shared/QueryState'
import { formatDayTime } from '../../shared/time'
import { toDisplayTxId } from '../../shared/txid'
import { Chip } from '../../shared/ui/Chip'
import { EnsName } from '../../shared/ui/EnsName'
import { ExtLink } from '../../shared/ui/ExtLink'
import { HashId } from '../../shared/ui/HashId'
import { Page } from '../../shared/ui/Page'
import { CheckList } from './CheckList'
import { DecisionChip } from './DecisionChip'
import s from './DecisionPage.module.css'
import { ACTION_LABELS, formatBps, ruleLabel, shortfallPercent } from './format'
import l from './layout.module.css'
import { isNotFound, useDecision } from './queries'
import { type DecisionView, type HcsRef, isSwapAction } from './source'

const donorLink = (ensName: string) => `/agents?donor=${encodeURIComponent(ensName)}`

function title(d: DecisionView) {
  if (isSwapAction(d.action)) return `Swap ${formatAmount(d.amount)} to USDC`
  return d.action === 'wait' ? 'Wait before swapping' : 'Skip the swap'
}

/** Where a block's numbers come from: the HCS message, with a HashScan link to its topic. */
function Source({ refs }: { refs: (HcsRef | null)[] }) {
  const shown = refs.filter((r): r is HcsRef => r !== null)
  if (shown.length === 0) return null
  return (
    <ul className={s.sources} aria-label="Source records">
      {shown.map((r) => (
        <li key={`${r.topicId}/${r.sequence}`}>
          <span>
            From <span className={`pb-hash ${s.type}`}>{r.label}</span> · HCS{' '}
            <span className="pb-hash">
              #{r.sequence} on {r.topicId}
            </span>{' '}
            · {formatDayTime(r.at, true)}
          </span>
          <ExtLink href={hashscanTopic(r.topicId)}>View topic</ExtLink>
        </li>
      ))}
    </ul>
  )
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
            The request feed has no treasury decision with the ID{' '}
            <span className="pb-hash">{decisionId}</span>. Decisions appear here once a donor's
            agent posts a <span className={`pb-hash ${s.type}`}>treasury.decision</span> record.
            This page checks again every 10 seconds.
          </p>
        </header>
      ) : (
        <QueryState query={query}>{(d) => <DecisionBody d={d} />}</QueryState>
      )}
    </Page>
  )
}

function Notices({ d }: { d: DecisionView }) {
  const unverified = d.verification.state === 'unverified' ? d.verification : null
  if (!unverified && d.notes.length === 0) return null
  return (
    <div className={s.notices}>
      {unverified && (
        <div className={s.notice} role="note">
          <strong>Unverified decision.</strong> {unverified.reason}. Anyone can post on the request
          feed; a decision counts only when it comes from the Hedera account in the donor's name
          under donors.probono.eth. Swaps are not matched to unverified decisions.
        </div>
      )}
      {d.notes.map((n) => (
        <div key={n} className={s.notice} role="note">
          {n}
        </div>
      ))}
    </div>
  )
}

function DecisionBody({ d }: { d: DecisionView }) {
  const failed = d.failedRule ? d.rules.find((r) => r.rule === d.failedRule) : undefined
  const swap = d.swap
  const ledger = swap?.ledger
  const swapRef = swap?.record ?? null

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
          <DecisionChip d={d} />
          {d.sample && <span className="pb-sample">Sample</span>}
          {d.verification.state === 'unverified' && <Chip tone="warning">Unverified</Chip>}
          <span>Proposed {formatDayTime(d.proposedAt, true)} by the agent of</span>
          <EnsName name={d.donor} to={donorLink(d.donor)} />
        </div>
      </header>

      <Notices d={d} />

      {/* The verdict and the four numbers a judge checks first. */}
      <section className={`pb-card ${s.verdictCard}`} aria-labelledby="verdict">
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
        <dl className={s.figures}>
          <div>
            <dt>Proposed amount</dt>
            <dd>{formatAmount(d.amount)}</dd>
          </div>
          <div>
            <dt>Quote</dt>
            <dd>{formatAmount(d.quote.usdcOut)}</dd>
            <dd className={s.figureSub}>for {formatAmount(d.quote.hbarIn)}</dd>
          </div>
          <div>
            <dt>Slippage limit</dt>
            <dd>{formatBps(d.slippageLimitBps)}</dd>
            <dd className={s.figureSub}>at least {formatAmount(d.minOutFloor)}</dd>
          </div>
          <div>
            <dt>{swap ? 'Received' : 'Swapped'}</dt>
            <dd>{swap ? formatAmount(swap.usdcOut) : 'Nothing'}</dd>
            {swap && <dd className={s.figureSub}>for {formatAmount(swap.hbarIn)}</dd>}
          </div>
        </dl>
        <Source refs={[d.record, swapRef]} />
      </section>

      <div className={l.cols}>
        <div className={l.main}>
          <section className="pb-card" aria-labelledby="proposal">
            <h2 id="proposal" className="pb-card__title">
              Proposal
            </h2>
            <dl className={`${l.rows} ${s.rows}`}>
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
                  {formatAmount(d.quote.hbarIn)} → {formatAmount(d.quote.usdcOut)}
                  <span className={s.sub}>
                    {d.quote.venue ? `${d.quote.venue}, ` : ''}quoted{' '}
                    {formatDayTime(d.quote.at, true)}
                    {d.quote.ageSec !== null && `, ${d.quote.ageSec} s before the decision record`}
                  </span>
                </dd>
              </div>
              <div>
                <dt>Quoted rate</dt>
                <dd>
                  {d.quote.rate ? `1 HBAR = ${d.quote.rate} USDC` : '—'}
                  <span className={s.sub}>USDC out ÷ HBAR in of the quote</span>
                </dd>
              </div>
              <div>
                <dt>Reference price</dt>
                <dd>
                  Not in the record
                  <span className={s.sub}>Part of the inputs committed by the inputs hash</span>
                </dd>
              </div>
            </dl>
            <Source refs={[d.record]} />
          </section>

          <section className="pb-card" aria-labelledby="limits">
            <h2 id="limits" className="pb-card__title">
              Policy limits
            </h2>
            <dl className={`${l.rows} ${s.rows}`}>
              <div>
                <dt>Slippage limit</dt>
                <dd>
                  {formatBps(d.slippageLimitBps)}{' '}
                  <span className="pb-hash">({d.slippageLimitBps} bps)</span>
                </dd>
              </div>
              <div>
                <dt>Minimum out at that limit</dt>
                <dd>{formatAmount(d.minOutFloor)}</dd>
              </div>
            </dl>
            {d.rules.length > 0 ? (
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
            ) : (
              <p className={`${s.note} ${s.muted}`}>
                The record carries the slippage limit. The donor's other limits (swap size, daily
                cap, reserve, quote age) are committed by the policy hash, not published in the
                record.
              </p>
            )}
            <Source refs={[d.record]} />
          </section>

          <section className="pb-card" aria-labelledby="reason">
            <h2 id="reason" className="pb-card__title">
              Agent's reason
            </h2>
            <p className={s.reason}>{d.reason}</p>
            {d.grantId && (
              <Link className={s.link} to={`${donorLink(d.donor)}#grant-${d.grantId}`}>
                See the five checks for grant {d.grantId}
              </Link>
            )}
            <Source refs={[d.record]} />
          </section>

          <section className="pb-card" aria-labelledby="result">
            <h2 id="result" className="pb-card__title">
              Final transaction
            </h2>
            {swap ? (
              <dl className={`${l.rows} ${s.rows}`}>
                <div>
                  <dt>Sent</dt>
                  <dd>{formatAmount(swap.hbarIn)}</dd>
                </div>
                <div>
                  <dt>Received</dt>
                  <dd className={s.strong}>{formatAmount(swap.usdcOut)}</dd>
                </div>
                <div>
                  <dt>Minimum out</dt>
                  <dd>{formatAmount(swap.minOut)}</dd>
                </div>
                <div>
                  <dt>Below the quote</dt>
                  <dd>{shortfallPercent(d.quote.usdcOut.value, swap.usdcOut.value)}</dd>
                </div>
                {ledger?.state === 'found' && (
                  <>
                    <div>
                      <dt>Ledger result</dt>
                      <dd>
                        <Chip tone={ledger.result === 'SUCCESS' ? 'success' : 'danger'}>
                          {ledger.result}
                        </Chip>
                      </dd>
                    </div>
                    <div>
                      <dt>Ledger: USDC credited</dt>
                      <dd>{formatAmount(ledger.usdcIn)}</dd>
                    </div>
                    <div>
                      <dt>Ledger: HBAR debited, fee excluded</dt>
                      <dd>{formatAmount(ledger.hbarOut)}</dd>
                    </div>
                    <div>
                      <dt>Executed</dt>
                      <dd>{formatDayTime(ledger.at, true)}</dd>
                    </div>
                  </>
                )}
                {ledger?.state === 'sample' && (
                  <div>
                    <dt>Executed</dt>
                    <dd>{formatDayTime(ledger.at, true)}</dd>
                  </div>
                )}
                {(ledger?.state === 'missing' || ledger?.state === 'unreadable') && (
                  <div>
                    <dt>Ledger result</dt>
                    <dd>
                      <Chip tone="warning">
                        {ledger.state === 'missing' ? 'Not found' : 'Not read'}
                      </Chip>
                    </dd>
                  </div>
                )}
              </dl>
            ) : (
              <p className={s.note}>
                {d.verdict === 'rejected'
                  ? `Nothing was swapped. The ${formatAmount(d.amount)} stay in the donor's agent account.`
                  : isSwapAction(d.action)
                    ? "The swap is approved. Its result appears here once the donor's agent posts treasury.swap."
                    : 'No swap was proposed.'}
              </p>
            )}
            <dl className="pb-facts">
              {swap && (
                <div className="pb-facts__wide">
                  <dt>Swap transaction</dt>
                  <dd>
                    <HashId value={toDisplayTxId(swap.txId)} label="swap transaction ID" />
                    <ExtLink href={hashscanTransaction(swap.txId)}>
                      Swap transaction on HashScan
                    </ExtLink>
                  </dd>
                </div>
              )}
              <div className="pb-facts__wide">
                <dt>Decision record</dt>
                <dd>
                  <span className="pb-hash">
                    topic {d.record.topicId} · sequence {d.record.sequence}
                  </span>
                  <ExtLink href={hashscanTopic(d.record.topicId)}>HCS record on HashScan</ExtLink>
                </dd>
              </div>
            </dl>
            <Source refs={[swapRef]} />
          </section>
        </div>

        <aside className={l.side} aria-label="Record details">
          <section className="pb-card" aria-labelledby="inputs">
            <h2 id="inputs" className="pb-card__title">
              Record inputs
            </h2>
            <p className={`${s.note} ${s.muted}`}>
              The hashes tie this decision to the donor's policy and to the inputs the agent saw,
              including the reference price.
            </p>
            <dl className="pb-facts">
              <div className="pb-facts__wide">
                <dt>Donor</dt>
                <dd>
                  <EnsName
                    name={d.donor}
                    to={donorLink(d.donor)}
                    unresolved={d.verification.state === 'unverified'}
                  />
                </dd>
              </div>
              {d.verification.state !== 'sample' && (
                <div className="pb-facts__wide">
                  <dt>Account in the donor's name</dt>
                  <dd>
                    {d.verification.donorAccount ? (
                      <ExtLink href={hashscanAccount(d.verification.donorAccount)}>
                        <span className="pb-hash">{d.verification.donorAccount}</span>
                      </ExtLink>
                    ) : (
                      'None'
                    )}
                  </dd>
                </div>
              )}
              {d.postedBy && (
                <div className="pb-facts__wide">
                  <dt>Posted by</dt>
                  <dd>
                    <span className="pb-hash">{d.postedBy}</span>
                  </dd>
                </div>
              )}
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
