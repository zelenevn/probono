import { type FormEvent, useEffect, useId } from 'react'
import { Link, useLocation, useSearchParams } from 'react-router'
import { formatUnits } from 'viem'
import { env } from '../../integrations/env'
import { IndexerError } from '../../integrations/indexer'
import { type Amount, formatAmount } from '../../shared/amount'
import { hashscanAccount, hashscanTransaction } from '../../shared/explorer'
import { QueryState } from '../../shared/QueryState'
import { Chip } from '../../shared/ui/Chip'
import { EnsName } from '../../shared/ui/EnsName'
import { ExtLink } from '../../shared/ui/ExtLink'
import { HashId } from '../../shared/ui/HashId'
import { Page } from '../../shared/ui/Page'
import { CheckList } from '../decisions/CheckList'
import { SAMPLE_DONOR } from '../decisions/fixtures'
import { formatDayTime, formatTime } from '../decisions/format'
import type { CheckedRequest, CheckId, Donor } from './api'
import s from './DonorPage.module.css'
import { MandateForm } from './MandateForm'
import { useDonor } from './queries'

const CHECK_TITLES: Record<CheckId, string> = {
  lab: 'Lab identity',
  grantKey: 'Grant account key',
  providers: 'Provider eligibility',
  budget: 'Budget',
  mandate: 'Mandate',
}

const MERIT_NOTE =
  'The agent checks identity, accounts, providers, budget and mandate. It cannot judge scientific merit.'

export function DonorPage() {
  const [params, setParams] = useSearchParams()
  const ensName = params.get('donor')?.trim() || (env.mocks ? SAMPLE_DONOR : '')
  const query = useDonor(ensName)
  const notFound = query.error instanceof IndexerError && query.error.status === 404

  return (
    <Page>
      <header className={s.header}>
        <h1 className={s.title}>For donors</h1>
        <p className={s.lede}>
          Set your mandate, fund your agent with HBAR, and review the five checks it runs before it
          funds a request.
        </p>
        {query.data && (
          <div className={s.meta}>
            <span className={s.metaItem}>
              Donor <EnsName name={query.data.ensName} />
            </span>
            <span className={s.metaItem}>
              Agent account <HashId value={query.data.agentAccount} label="agent account ID" />
            </span>
          </div>
        )}
      </header>

      {ensName === '' || notFound ? (
        <DonorLookup
          initial={ensName}
          notFound={notFound}
          onSubmit={(name) => setParams({ donor: name })}
        />
      ) : (
        <QueryState query={query}>{(donor) => <DonorView donor={donor} />}</QueryState>
      )}
    </Page>
  )
}

function DonorLookup({
  initial,
  notFound,
  onSubmit,
}: {
  initial: string
  notFound: boolean
  onSubmit: (name: string) => void
}) {
  const id = useId()
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const name = String(new FormData(e.currentTarget).get('donor') ?? '').trim()
    if (name) onSubmit(name)
  }
  return (
    <form className={`pb-card pb-card--boxed ${s.lookup}`} onSubmit={submit}>
      <div className="pb-field">
        <label className="pb-label" htmlFor={id}>
          Donor ENS name
        </label>
        <input
          className="pb-input pb-input--mono"
          id={id}
          name="donor"
          defaultValue={initial}
          placeholder="your-fund.donors.probono.eth"
          autoComplete="off"
          spellCheck={false}
          aria-invalid={notFound ? true : undefined}
          aria-describedby={`${id}-hint`}
        />
        <p className={notFound ? 'pb-error' : 'pb-hint'} id={`${id}-hint`}>
          {notFound
            ? `No donor agent is indexed under ${initial}. Check the name and try again.`
            : 'The platform has no donor sign-in. Enter the name your agent was registered under.'}
        </p>
      </div>
      <div>
        <button type="submit" className="pb-btn pb-btn--primary">
          Show donor
        </button>
      </div>
    </form>
  )
}

function amountParts(a: Amount) {
  return (
    <>
      {formatUnits(a.value, a.decimals)} <small>{a.symbol}</small>
    </>
  )
}

function OutcomeChip({ outcome }: { outcome: CheckedRequest['outcome'] }) {
  if (outcome === 'funded') return <Chip tone="success">Funded</Chip>
  if (outcome === 'declined') return <Chip tone="danger">Declined</Chip>
  return <Chip tone="info">Waiting for swap</Chip>
}

const percent = (part: bigint, whole: bigint) =>
  whole > 0n ? Number((part * 1000n) / whole) / 10 : 0

function DonorView({ donor }: { donor: Donor }) {
  const { hash } = useLocation()
  const funded = donor.requests.filter((r) => r.outcome === 'funded')
  const largest = funded.reduce<Amount | null>(
    (max, r) => (max === null || r.amount.value > max.value ? r.amount : max),
    null,
  )
  const budget = donor.mandate.totalBudget
  const givenPct = Math.min(100, percent(donor.given.value, budget.value))

  // Decision pages link to #grant-<id>: scroll to it once the data is in.
  useEffect(() => {
    if (hash.startsWith('#grant-')) document.getElementById(hash.slice(1))?.scrollIntoView()
  }, [hash])

  return (
    <div className={s.cols}>
      <div className={s.main}>
        <MandateForm key={donor.ensName} donor={donor.ensName} mandate={donor.mandate} />

        <section className={s.requests} aria-labelledby="requests">
          <div className={s.sectionHead}>
            <h2 id="requests" className={s.h2}>
              Requests your agent checked
            </h2>
            <span className={s.muted}>
              {donor.requests.length} checked · {funded.length} funded · updated{' '}
              {formatDayTime(donor.updatedAt)}
            </span>
          </div>
          <p className={s.merit}>
            For each request the agent records five checks. It cannot judge scientific merit:
            whether the research is worth doing is your call when you choose your fields.
          </p>
          {donor.requests.length === 0 ? (
            <p className={s.muted}>Your agent has not checked any requests yet.</p>
          ) : (
            <ul className="pb-payments">
              {donor.requests.map((r, i) => (
                <li key={r.grantId} id={`grant-${r.grantId}`}>
                  <details
                    className="pb-payment"
                    open={i === 0 || r.outcome === 'declined' || hash === `#grant-${r.grantId}`}
                  >
                    <summary>
                      <span className="pb-payment__who">{r.title}</span>
                      <span className="pb-payment__meta">
                        Grant {r.grantId} · {r.lab.ensName.split('.')[0]} ·{' '}
                        {formatDayTime(r.checkedAt)}
                      </span>
                      <span className="pb-payment__amount">{amountParts(r.amount)}</span>
                      <span className="pb-payment__status">
                        <OutcomeChip outcome={r.outcome} />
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
                      <CheckList
                        label={`Checks for grant ${r.grantId}`}
                        items={r.checks.map((c) => ({
                          key: c.id,
                          title: CHECK_TITLES[c.id],
                          result: c.result,
                          detail: c.detail,
                          reason: c.reason,
                        }))}
                      />
                      <p className="pb-checks__note">{MERIT_NOTE}</p>
                      <p className={s.links}>
                        <Link to={`/grants/${encodeURIComponent(r.grantId)}`}>
                          Grant {r.grantId}
                        </Link>
                        {r.decisionId && (
                          <Link to={`/decisions/${encodeURIComponent(r.decisionId)}`}>
                            Swap decision {r.decisionId}
                          </Link>
                        )}
                        {r.fundingTxId && (
                          <ExtLink href={hashscanTransaction(r.fundingTxId)}>
                            Funding payment on HashScan
                          </ExtLink>
                        )}
                      </p>
                    </div>
                  </details>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      <aside className={s.side} aria-label="Agent account and budget">
        <section className="pb-card" aria-labelledby="agent">
          <h2 id="agent" className={s.h2}>
            Fund your agent
          </h2>
          <p className={s.body}>
            Send HBAR from your wallet to your agent's account. It swaps HBAR to USDC only when a
            request passes all five checks.
          </p>
          <div>
            <HashId value={donor.agentAccount} label="agent account ID" />
          </div>
          <dl className={s.kv}>
            <div>
              <dt>HBAR balance</dt>
              <dd>{formatAmount(donor.balances.hbar)}</dd>
            </div>
            <div>
              <dt>USDC balance</dt>
              <dd>{formatAmount(donor.balances.usdc)}</dd>
            </div>
            <div>
              <dt>Checked</dt>
              <dd>{formatTime(donor.balances.checkedAt)}</dd>
            </div>
          </dl>
          <ExtLink href={hashscanAccount(donor.agentAccount)} className={s.sideLink}>
            Agent account on HashScan
          </ExtLink>
        </section>

        <section className="pb-card" aria-labelledby="budget">
          <h2 id="budget" className={s.h2}>
            Budget
          </h2>
          <div className="pb-progress">
            <div
              className="pb-progress__track"
              role="progressbar"
              aria-label="Budget given"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={givenPct}
            >
              <div className="pb-progress__fill" style={{ width: `${givenPct}%` }} />
            </div>
            <div className="pb-progress__labels">
              <strong>{formatAmount(donor.given)} given</strong>
              <span>of {formatUnits(budget.value, budget.decimals)}</span>
            </div>
          </div>
          <dl className={s.kv}>
            <div>
              <dt>Grants funded</dt>
              <dd>{funded.length}</dd>
            </div>
            <div>
              <dt>Largest gift</dt>
              <dd>{largest ? formatAmount(largest) : '—'}</dd>
            </div>
            <div>
              <dt>Refunds received</dt>
              <dd>{formatAmount(donor.refunded)}</dd>
            </div>
          </dl>
        </section>

        <section className="pb-card" aria-labelledby="swaps">
          <h2 id="swaps" className={s.h2}>
            Swap decisions
          </h2>
          {donor.decisions.length === 0 ? (
            <p className={s.muted}>No swap proposals yet.</p>
          ) : (
            <ul className={s.decisions}>
              {donor.decisions.map((d) => (
                <li key={d.decisionId}>
                  <span>
                    <Link className="pb-hash" to={`/decisions/${encodeURIComponent(d.decisionId)}`}>
                      {d.decisionId}
                    </Link>{' '}
                    · {formatAmount(d.amount)}
                  </span>
                  {d.verdict === 'rejected' ? (
                    <Chip status="rejected" />
                  ) : d.executed ? (
                    <Chip tone="success">Executed</Chip>
                  ) : (
                    <Chip status="approved" />
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
      </aside>
    </div>
  )
}
