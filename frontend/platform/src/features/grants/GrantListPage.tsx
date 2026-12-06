import { useId, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { hashscanTopic } from '../../shared/explorer'
import { QueryState } from '../../shared/QueryState'
import { formatTime } from '../../shared/time'
import { EnsName } from '../../shared/ui/EnsName'
import { ExtLink } from '../../shared/ui/ExtLink'
import { ArrowRight } from '../../shared/ui/icons'
import { Page } from '../../shared/ui/Page'
import type { GrantSummary } from './api'
import { GrantCard, grantPath } from './GrantCard'
import s from './GrantListPage.module.css'
import { useGrants } from './queries'
import { type GrantList, unverifiedReason } from './source'

const PAGE_SIZE = 6

const STATUSES = [
  { value: '', label: 'All' },
  { value: 'open', label: 'Open' },
  { value: 'active', label: 'Active' },
  { value: 'closed', label: 'Closed' },
] as const

type StatusFilter = (typeof STATUSES)[number]['value']

/** Expired grants (funding fell short) are finished too, so they sit under Closed. */
const inStatus = (g: GrantSummary, status: StatusFilter) =>
  status === '' || g.status === status || (status === 'closed' && g.status === 'expired')

const matchesSearch = (g: GrantSummary, q: string) => {
  const needle = q.trim().toLowerCase()
  if (!needle) return true
  return [g.title, g.id, g.lab.ensName, g.field].some((v) => v?.toLowerCase().includes(needle))
}

const CheckMark = () => (
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <path
      d="M3.5 8.3l3 3 6-6.3"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
)

export function GrantListPage() {
  const query = useGrants()
  const [params, setParams] = useSearchParams()
  const status = (STATUSES.find((o) => o.value === params.get('status'))?.value ??
    '') as StatusFilter
  const field = params.get('field') ?? ''
  const q = params.get('q') ?? ''
  const [limit, setLimit] = useState(PAGE_SIZE)
  const ids = useId()

  // Filters live in the URL so a filtered list can be shared or reloaded.
  const setParam = (key: string, value: string) => {
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev)
        if (value) next.set(key, value)
        else next.delete(key)
        return next
      },
      { replace: true },
    )
    setLimit(PAGE_SIZE)
  }

  return (
    <Page className={s.page}>
      <div className={s.head}>
        <div className={s.intro}>
          <h1 className="pb-title">Grants</h1>
          <p className={s.lede}>
            Every grant on Probono, from first donation to final report. Budgets and spending are in
            USDC, and every payment links to HashScan.
          </p>
        </div>
        <Link className="pb-btn pb-btn--secondary" to="/agents">
          Give through an agent <ArrowRight />
        </Link>
      </div>

      <QueryState query={query}>
        {(data) => {
          const { grants } = data
          const fields = [
            ...new Set(grants.flatMap((g) => (g.field === null ? [] : [g.field]))),
          ].sort()
          const byField = grants.filter((g) => !field || g.field === field)
          const countFor = (st: StatusFilter) => byField.filter((g) => inStatus(g, st)).length
          const shown = byField.filter((g) => inStatus(g, status) && matchesSearch(g, q))
          const visible = shown.slice(0, limit)
          const more = Math.min(PAGE_SIZE, shown.length - visible.length)

          return (
            <>
              <search>
                <form className={s.filters} onSubmit={(e) => e.preventDefault()}>
                  <fieldset className={`pb-choices ${s.statuses}`}>
                    <legend className="pb-visually-hidden">Status</legend>
                    {STATUSES.map((o) => (
                      <label key={o.value} className="pb-choice">
                        <input
                          type="radio"
                          name="status"
                          value={o.value}
                          checked={status === o.value}
                          onChange={() => setParam('status', o.value)}
                        />
                        <CheckMark />
                        {o.label} · {countFor(o.value)}
                      </label>
                    ))}
                  </fieldset>
                  <div className={`pb-field ${s.field}`}>
                    <label className="pb-label" htmlFor={`${ids}-field`}>
                      Research field
                    </label>
                    <select
                      className="pb-input"
                      id={`${ids}-field`}
                      value={field}
                      onChange={(e) => setParam('field', e.target.value)}
                    >
                      <option value="">All fields</option>
                      {fields.map((f) => (
                        <option key={f} value={f}>
                          {f}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className={`pb-field ${s.search}`}>
                    <label className="pb-label" htmlFor={`${ids}-q`}>
                      Search
                    </label>
                    <input
                      className="pb-input"
                      id={`${ids}-q`}
                      type="search"
                      placeholder="Title, lab or grant ID"
                      value={q}
                      onChange={(e) => setParam('q', e.target.value)}
                    />
                  </div>
                </form>
              </search>

              <div className={s.results}>
                <p className={s.status} aria-live="polite">
                  Showing {visible.length} of {grants.length} grants. Read live from Hedera and ENS
                  at {formatTime(query.dataUpdatedAt, true)}
                  {data.ignored > 0 &&
                    `, ignoring ${data.ignored} invalid ${data.ignored === 1 ? 'message' : 'messages'} on the request feed`}
                  .{' '}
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
                  <p className={s.liveError} role="alert">
                    Live grants couldn't be read: {data.liveError} Showing sample grants only.
                  </p>
                )}
                {grants.length === 0 ? (
                  <p className={s.empty}>
                    No verified grants yet. A grant appears here once a lab posts a request on the
                    request feed from the account in its labs.probono.eth name.
                  </p>
                ) : shown.length === 0 ? (
                  <p className={s.empty}>No grants match these filters.</p>
                ) : (
                  <ul className="pb-grants">
                    {visible.map((g) => (
                      <li key={g.id}>
                        <GrantCard grant={g} />
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              {more > 0 && (
                <button
                  type="button"
                  className={`pb-btn pb-btn--ghost ${s.more}`}
                  onClick={() => setLimit((n) => n + PAGE_SIZE)}
                >
                  Show {more} more {more === 1 ? 'grant' : 'grants'}
                </button>
              )}
              <Unverified data={data} />
            </>
          )
        }}
      </QueryState>
    </Page>
  )
}

/** Requests whose author has no valid lab name: listed, never counted as grants. */
function Unverified({ data }: { data: GrantList }) {
  const n = data.unverified.length
  if (n === 0) return null
  return (
    <details className={s.unverified}>
      <summary>
        {n} unverified {n === 1 ? 'request' : 'requests'}
      </summary>
      <p className={s.unverifiedNote}>
        Anyone can post on the request feed. A request counts as a grant only when it comes from the
        Hedera account recorded in the lab's name under labs.probono.eth.
      </p>
      <ul className={s.unverifiedList}>
        {data.unverified.map((u) => (
          <li key={`${u.topicId}/${u.sequence}`} className={s.unverifiedItem}>
            <Link to={grantPath(u.grantId)}>{u.title}</Link>
            <span className={s.unverifiedMeta}>
              <span className="pb-hash">{u.grantId}</span>
              <EnsName name={u.lab} unresolved />
              <span>
                posted by <span className="pb-hash">{u.postedBy ?? 'unknown'}</span>
              </span>
            </span>
            <span className={s.unverifiedReason}>{unverifiedReason(u.reason)}</span>
            <ExtLink href={hashscanTopic(u.topicId)}>
              Request #{u.sequence} on topic {u.topicId}
            </ExtLink>
          </li>
        ))}
      </ul>
    </details>
  )
}
