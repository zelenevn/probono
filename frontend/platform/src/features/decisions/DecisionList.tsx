import { Link } from 'react-router'
import { formatAmount } from '../../shared/amount'
import { hashscanTopic } from '../../shared/explorer'
import { QueryState } from '../../shared/QueryState'
import { formatDayTime, formatTime } from '../../shared/time'
import { Chip } from '../../shared/ui/Chip'
import { ExtLink } from '../../shared/ui/ExtLink'
import { DecisionChip } from './DecisionChip'
import s from './DecisionList.module.css'
import { useDecisions } from './queries'
import type { DecisionView, DecisionList as List } from './source'

const decisionPath = (id: string) => `/decisions/${encodeURIComponent(id)}`

function Row({ d }: { d: DecisionView }) {
  return (
    <li className={s.item}>
      <span className={s.what}>
        <span>
          <Link className="pb-hash" to={decisionPath(d.decisionId)}>
            {d.decisionId}
          </Link>{' '}
          · {formatAmount(d.amount)}
        </span>
        <span className={s.when}>
          {formatDayTime(d.proposedAt)}
          {!d.sample && ` · HCS #${d.record.sequence}`}
        </span>
      </span>
      <span className={s.badges}>
        {d.sample && <span className="pb-sample">Sample</span>}
        {d.verification.state === 'unverified' && <Chip tone="warning">Unverified</Chip>}
        <DecisionChip d={d} />
      </span>
    </li>
  )
}

function Counts({ data }: { data: List }) {
  const skipped = [
    data.other > 0 && `${data.other} other ${data.other === 1 ? 'message' : 'messages'}`,
    data.invalid > 0 && `${data.invalid} invalid`,
    data.duplicates > 0 && `${data.duplicates} duplicate`,
    data.orphanSwaps > 0 &&
      `${data.orphanSwaps} unmatched ${data.orphanSwaps === 1 ? 'swap' : 'swaps'}`,
  ].filter(Boolean)
  return skipped.length > 0 ? <>, skipping {skipped.join(', ')}</> : null
}

/**
 * Treasury decisions, newest first by consensus time: one donor's when `donor` is set, else
 * every donor's. Read live from the request feed; samples follow with VITE_MOCKS=1.
 */
export function DecisionListCard({ donor }: { donor: string | null }) {
  const query = useDecisions(donor)
  return (
    <section className="pb-card" aria-labelledby="swaps">
      <h2 id="swaps" className="pb-card__title">
        Swap decisions
      </h2>
      <QueryState query={query}>
        {(data) => (
          <>
            <p className={s.status} aria-live="polite">
              Read live from HCS topic{' '}
              <ExtLink href={hashscanTopic(data.topicId)}>{data.topicId}</ExtLink> at{' '}
              {formatTime(query.dataUpdatedAt, true)}
              <Counts data={data} />.{' '}
              <button
                type="button"
                className={s.linkButton}
                onClick={() => query.refetch()}
                disabled={query.isFetching}
              >
                {query.isFetching ? 'Refreshing…' : 'Refresh'}
              </button>
            </p>
            {data.liveError && (
              <p className={s.error} role="alert">
                Live decisions couldn't be read: {data.liveError} Showing sample decisions only.
              </p>
            )}
            {data.decisions.length === 0 ? (
              <p className={s.empty}>
                No treasury decisions{donor ? ' for this donor' : ''} yet. A decision appears here
                when a donor's agent posts{' '}
                <span className={`pb-hash ${s.type}`}>treasury.decision</span> on the request feed
                from the account in its donors.probono.eth name.
              </p>
            ) : (
              <ul className={s.list}>
                {data.decisions.map((d) => (
                  <Row key={`${d.sample ? 'sample' : 'live'}/${d.decisionId}`} d={d} />
                ))}
              </ul>
            )}
            <Unverified data={data} />
          </>
        )}
      </QueryState>
    </section>
  )
}

/** Decisions whose author does not hold the donor name: listed, never counted. */
function Unverified({ data }: { data: List }) {
  const n = data.unverified.length
  if (n === 0) return null
  return (
    <details className={s.unverified}>
      <summary>
        {n} unverified {n === 1 ? 'decision' : 'decisions'}
      </summary>
      <ul className={s.list}>
        {data.unverified.map((d) => (
          <li key={`${d.record.topicId}/${d.record.sequence}`} className={s.item}>
            <span className={s.what}>
              <Link className="pb-hash" to={decisionPath(d.decisionId)}>
                {d.decisionId}
              </Link>
              <span className={s.when}>
                {d.donor} · posted by <span className="pb-hash">{d.postedBy ?? 'unknown'}</span> ·
                HCS #{d.record.sequence}
              </span>
              {d.verification.state === 'unverified' && (
                <span className={s.reason}>{d.verification.reason}</span>
              )}
            </span>
          </li>
        ))}
      </ul>
    </details>
  )
}
