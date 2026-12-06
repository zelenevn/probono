import { type FormEvent, useEffect, useId } from 'react'
import { Link, useLocation, useSearchParams } from 'react-router'
import { env } from '../../integrations/env'
import { probono } from '../../integrations/probono'
import { type Amount, formatAmount, formatMoney } from '../../shared/amount'
import { hashscanAccount, hashscanTopic, hashscanTransaction } from '../../shared/explorer'
import { QueryState } from '../../shared/QueryState'
import { formatDayTime, formatTime } from '../../shared/time'
import { Chip } from '../../shared/ui/Chip'
import { EnsName } from '../../shared/ui/EnsName'
import { ExtLink } from '../../shared/ui/ExtLink'
import { HashId } from '../../shared/ui/HashId'
import { Page } from '../../shared/ui/Page'
import { useWallet } from '../../shared/wallet/WalletProvider'
import { StartDonorAgent } from '../agent/StartDonorAgent'
import { CheckList } from '../decisions/CheckList'
import { DecisionListCard } from '../decisions/DecisionList'
import l from '../decisions/layout.module.css'
import { type DonorActivity, FUNDING_CHECK_TITLES, totalGiven } from './activity'
import s from './DonorPage.module.css'
import { useDonorName } from './donorName'
import { SAMPLE_DONOR } from './fixtures'
import g from './Giving.module.css'
import { useAgentAccount, useDonorActivity } from './queries'

const MERIT_NOTE =
  'The agent checks identity, accounts, providers, budget and mandate. It cannot judge scientific merit.'

const PROBLEMS = {
  'not-under-donors': 'This name is not under donors.probono.eth, so no message can count as its.',
  unresolved:
    'This name has no hedera.account record in ENS, so no message on the feed can be checked as its.',
  'account-mismatch': '',
} as const

/** Starting values for the mandate form: the mandate itself is never published. */

const usdc = (value: bigint): Amount => ({
  value,
  decimals: probono.usdc.decimals,
  symbol: 'USDC',
})
const hbar = (value: bigint): Amount => ({ value, decimals: 8, symbol: 'HBAR' })

export function AgentsPage() {
  const wallet = useWallet()
  const account = wallet.status === 'connected' ? wallet.accountId : null
  const name = useDonorName(account)
  const [params, setParams] = useSearchParams()
  // The lookup starts on ?donor=, else the wallet's own issued name, else the sample donor.
  const ownName = name.state === 'issued' ? name.application.ensName : ''
  const ensName = params.get('donor')?.trim() || ownName || (env.mocks ? SAMPLE_DONOR : '')
  const query = useDonorActivity(ensName)
  const { hash } = useLocation()

  // Donor-name cards link to #lookup, grant pages to #start.
  useEffect(() => {
    if (hash === '#lookup' || hash === '#start')
      document.getElementById(hash.slice(1))?.scrollIntoView()
  }, [hash])

  return (
    <Page>
      <header className={s.header}>
        <h1 className="pb-title">Donor agents</h1>
        <p className={s.lede}>
          Let an AI agent fund grants for you. It reads every new request, checks it, and funds the
          ones that pass, within limits you set. Everything it does is public.
        </p>
      </header>

      <div className={g.sections}>
        <section className={g.section} aria-labelledby="how-title">
          <h2 id="how-title" className={g.sectionTitle}>
            How it works
          </h2>
          <ol className={g.steps}>
            <li>
              <div>
                <strong>You set the limits</strong>
                <span>
                  How much per grant, what share of one grant’s budget, the total, and how it may
                  swap HBAR for USDC. The agent’s tools refuse anything outside them.
                </span>
              </div>
            </li>
            <li>
              <div>
                <strong>It checks every request</strong>
                <span>
                  The lab’s name, the grant account’s key, the providers, the budget at live prices
                  and your mandate. It funds only when all five pass; whether the research is worth
                  doing stays your call.
                </span>
              </div>
            </li>
            <li>
              <div>
                <strong>Everything is on the record</strong>
                <span>
                  Each gift and each swap is posted to Hedera with its checks, so anyone can see
                  what your agent did and why. Your wallet can always empty its account.
                </span>
              </div>
            </li>
          </ol>
        </section>

        <section id="start" className={g.section} aria-labelledby="start-title">
          <div className={g.stack}>
            <h2 id="start-title" className={g.sectionTitle}>
              Start a donor agent
            </h2>
            <p className={s.lede}>
              It runs in Claude Code. Your wallet signs once, to create the agent’s account.
            </p>
          </div>
          <StartDonorAgent />
        </section>

        <section id="lookup" className={g.section} aria-labelledby="lookup-title">
          <div className={g.stack}>
            <h2 id="lookup-title" className={g.sectionTitle}>
              What an agent did
            </h2>
            <p className={s.lede}>Enter a donor name to see its agent’s gifts and checks.</p>
          </div>
          <DonorLookup
            key={ensName}
            initial={ensName}
            onSubmit={(next) => setParams({ donor: next })}
          />
          {ensName !== '' && (
            <div className={s.meta}>
              <span className={s.metaItem}>
                Donor <EnsName name={ensName} />
              </span>
              {query.data?.account && (
                <span className={s.metaItem}>
                  Agent account <HashId value={query.data.account} label="agent account ID" />
                </span>
              )}
            </div>
          )}
          {ensName !== '' && (
            <QueryState query={query}>{(activity) => <DonorView activity={activity} />}</QueryState>
          )}
          <div className={s.standalone}>
            <DecisionListCard donor={ensName === '' ? null : (query.data?.donor ?? null)} />
          </div>
        </section>
      </div>
    </Page>
  )
}

function DonorLookup({ initial, onSubmit }: { initial: string; onSubmit: (name: string) => void }) {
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
          aria-describedby={`${id}-hint`}
        />
        <p className="pb-hint" id={`${id}-hint`}>
          The platform has no donor sign-in. Enter the name your agent was registered under; its
          activity is read from the request feed on Hedera.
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

function DonorView({ activity }: { activity: DonorActivity }) {
  const { hash } = useLocation()
  const { fundings } = activity
  const largest = fundings.reduce<bigint | null>(
    (max, f) => (max === null || f.amount > max ? f.amount : max),
    null,
  )
  const topicId = fundings[0]?.topicId ?? probono.topics.requests.id

  // Decision pages link to #grant-<id>: scroll to it once the data is in.
  useEffect(() => {
    if (hash.startsWith('#grant-')) document.getElementById(hash.slice(1))?.scrollIntoView()
  }, [hash])

  return (
    <div className={l.cols}>
      <div className={l.main}>
        {activity.problem && (
          <p className="pb-notice" role="status">
            {PROBLEMS[activity.problem]}
          </p>
        )}

        <section className={s.requests} aria-labelledby="requests">
          <div className={s.sectionHead}>
            <h2 id="requests" className="pb-card__title">
              Grants your agent funded
            </h2>
            <span className={s.muted}>
              {fundings.length} funded · read from HCS topic{' '}
              <ExtLink href={hashscanTopic(topicId)}>{topicId}</ExtLink>
            </span>
          </div>
          <p className={s.merit}>
            Each <span className="pb-hash">grant.funding</span> message records the five checks the
            agent ran before it paid. It cannot judge scientific merit: whether the research is
            worth doing is your call when you choose your fields.
          </p>
          {activity.foreign > 0 && (
            <p className={s.muted} role="status">
              {activity.foreign} {activity.foreign === 1 ? 'message names' : 'messages name'} this
              donor but {activity.foreign === 1 ? 'was' : 'were'} posted from another account, so{' '}
              {activity.foreign === 1 ? 'it is' : 'they are'} not shown.
            </p>
          )}
          {fundings.length === 0 ? (
            <p className={s.muted}>
              Your agent has not funded a grant yet. A funding appears here when it posts{' '}
              <span className="pb-hash">grant.funding</span> from the account in your donor name.
            </p>
          ) : (
            <ul className="pb-payments">
              {fundings.map((f, i) => (
                <li key={f.txId} id={`grant-${f.grantId}`}>
                  <details
                    className="pb-payment"
                    open={
                      i === 0 ||
                      f.checks.some((c) => c.result === 'fail') ||
                      hash === `#grant-${f.grantId}`
                    }
                  >
                    <summary>
                      <span className="pb-payment__who">{f.title ?? `Grant ${f.grantId}`}</span>
                      <span className="pb-payment__meta">
                        Grant {f.grantId}
                        {f.lab && ` · ${f.lab.split('.')[0]}`} ·{' '}
                        {formatDayTime(new Date(f.at).toISOString())}
                      </span>
                      <span className="pb-payment__amount">
                        {formatMoney(usdc(f.amount))} <small>USDC</small>
                      </span>
                      <span className="pb-payment__status">
                        {f.checks.every((c) => c.result === 'pass') ? (
                          <Chip tone="success">Funded</Chip>
                        ) : (
                          <Chip tone="warning">Funded, check failed</Chip>
                        )}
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
                        label={`Checks for grant ${f.grantId}`}
                        checks={f.checks}
                        keyOf={(c) => c.id}
                        title={(c) => FUNDING_CHECK_TITLES[c.id]}
                      />
                      <p className="pb-checks__note">{MERIT_NOTE}</p>
                      {!f.paidByDonor && (
                        <p className="pb-notice" role="status">
                          The transfer {f.txId} was paid by another account than the donor's.
                        </p>
                      )}
                      <p className={s.links}>
                        <Link to={`/grants/${encodeURIComponent(f.grantId)}`}>
                          Grant {f.grantId}
                        </Link>
                        <ExtLink href={hashscanTransaction(f.txId)}>
                          Funding payment on HashScan
                        </ExtLink>
                        <span className={s.muted}>HCS #{f.sequence}</span>
                      </p>
                    </div>
                  </details>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      <aside className={l.side} aria-label="Agent account and mandate">
        <AgentCard account={activity.account} />

        <section className="pb-card" aria-labelledby="given">
          <h2 id="given" className="pb-card__title">
            Given
          </h2>
          <dl className={l.rows}>
            <div>
              <dt>Total funded</dt>
              <dd>{formatAmount(usdc(totalGiven(activity)))}</dd>
            </div>
            <div>
              <dt>Grants funded</dt>
              <dd>{fundings.length}</dd>
            </div>
            <div>
              <dt>Largest gift</dt>
              <dd>{largest !== null ? formatAmount(usdc(largest)) : '—'}</dd>
            </div>
          </dl>
          <p className={s.muted}>
            Refunds to the agent appear on each grant's page; this list holds what the agent
            reported funding.
          </p>
        </section>

        <section className="pb-card" aria-labelledby="mandate-hash">
          <h2 id="mandate-hash" className="pb-card__title">
            Mandate in force
          </h2>
          <p className={s.body}>
            The mandate stays with your agent and is never published. Each swap decision records its
            hash, so you can check the agent used the one you gave it.
          </p>
          {activity.policyHash ? (
            <dl className={l.rows}>
              <div>
                <dt>Policy hash</dt>
                <dd>
                  <HashId value={activity.policyHash} label="policy hash" wrap />
                </dd>
              </div>
              <div>
                <dt>From decision</dt>
                <dd>
                  <Link
                    to={`/decisions/${encodeURIComponent(activity.decisions[0]?.decisionId ?? '')}`}
                  >
                    {activity.decisions[0]?.decisionId}
                  </Link>
                </dd>
              </div>
              {activity.policyHashes > 1 && (
                <div>
                  <dt>Hashes used</dt>
                  <dd>{activity.policyHashes}</dd>
                </div>
              )}
            </dl>
          ) : (
            <p className={s.muted}>No swap decision yet, so no policy hash is recorded.</p>
          )}
        </section>
      </aside>
    </div>
  )
}

function AgentCard({ account }: { account: string | null }) {
  const query = useAgentAccount(account)
  return (
    <section className="pb-card" aria-labelledby="agent">
      <h2 id="agent" className="pb-card__title">
        Fund your agent
      </h2>
      <p className={s.body}>
        Top up your agent's account with HBAR from your wallet. It swaps HBAR to USDC only when a
        request passes all five checks.
      </p>
      {account === null ? (
        <p className={s.muted}>
          The donor name has no hedera.account record, so there is no agent account to show.
        </p>
      ) : (
        <>
          <div>
            <HashId value={account} label="agent account ID" />
          </div>
          <QueryState query={query}>
            {(a) => (
              <dl className={l.rows}>
                <div>
                  <dt>HBAR balance</dt>
                  <dd>{formatAmount(hbar(a.hbar))}</dd>
                </div>
                <div>
                  <dt>USDC balance</dt>
                  <dd>{a.usdc === null ? 'Not associated' : formatAmount(usdc(a.usdc))}</dd>
                </div>
                <div>
                  <dt>Checked</dt>
                  <dd>{formatTime(a.checkedAt, true)}</dd>
                </div>
              </dl>
            )}
          </QueryState>
          <p className={s.links}>
            <ExtLink href={hashscanAccount(account)} className={s.sideLink}>
              Agent account on HashScan
            </ExtLink>
            <Link to={`/owner?account=${encodeURIComponent(account)}`} className={s.sideLink}>
              Withdraw or revoke as owner
            </Link>
          </p>
        </>
      )}
    </section>
  )
}
