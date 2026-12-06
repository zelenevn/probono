import { useQuery } from '@tanstack/react-query'
import { Link, useSearchParams } from 'react-router'
import {
  ENS_PARENT,
  type ProviderDirectory,
  type ProviderEntry,
  type ProviderRecords,
  type ProviderUnresolved,
} from '../../integrations/ens'
import { ensExplorerName, hashscanAccount } from '../../shared/explorer'
import { QueryState } from '../../shared/QueryState'
import { formatTime } from '../../shared/time'
import { Chip } from '../../shared/ui/Chip'
import { EnsName } from '../../shared/ui/EnsName'
import { ExtLink } from '../../shared/ui/ExtLink'
import { ArrowRight } from '../../shared/ui/icons'
import { Page } from '../../shared/ui/Page'
import { filterProviders, parseStatusFilter, type StatusFilter } from './filter'
import s from './ProvidersPage.module.css'
import { providersQuery } from './queries'

const PROTOCOLS: Record<string, string> = { openai: 'OpenAI-compatible', http: 'HTTP' }
const isUrl = (value: string) => /^https?:\/\//i.test(value)
const PROVIDERS_NAME = `providers.${ENS_PARENT}`
const ENS_APP_PROVIDERS = `https://sepolia.app.ens.domains/${PROVIDERS_NAME}`

function readAtLabel(data: ProviderDirectory, updatedAt: number) {
  if (data.blockNumber === null) return 'Sample data, not read from Sepolia.'
  const block = data.blockNumber.toLocaleString('en-US')
  const at = formatTime(updatedAt)
  return data.readAt === 'block'
    ? `Read at Sepolia block ${block}, ${at}.`
    : `Read from the Sepolia chain head at block ${block}, ${at}.`
}

export function ProvidersPage() {
  const query = useQuery(providersQuery)
  const [params, setParams] = useSearchParams()
  const q = params.get('q') ?? ''
  const status = parseStatusFilter(params.get('status'))

  const setParam = (key: string, value: string) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev)
        if (value) next.set(key, value)
        else next.delete(key)
        return next
      },
      { replace: true },
    )

  const all = query.data?.providers ?? []
  const count = (st: StatusFilter) =>
    query.data
      ? ` (${st === 'all' ? all.length : all.filter((p) => p.resolved && p.status === st).length})`
      : ''

  return (
    <Page className={s.page}>
      <div className={s.head}>
        <div className={s.intro}>
          <h1 className="pb-title">Providers</h1>
          <p className={s.lede}>
            Labs pay providers approved under <span className="mono">{PROVIDERS_NAME}</span>. Each
            row is read live from the provider's ENS records on Sepolia.
          </p>
        </div>
        <aside className={s.join} aria-labelledby="join-title">
          <h2 id="join-title" className={s.joinTitle}>
            Run a model gateway?
          </h2>
          <p className={s.joinText}>
            Get listed here and paid in USDC per call. Apply with your Hedera wallet; a person
            reviews every provider.
          </p>
          <Link className="pb-btn pb-btn--primary" to="/providers/apply">
            Apply as a provider <ArrowRight />
          </Link>
        </aside>
      </div>

      <search className={s.tools}>
        <div className={`pb-field ${s.searchField}`}>
          <label className="pb-label" htmlFor="provider-q">
            Search by name or model
          </label>
          <input
            className="pb-input"
            id="provider-q"
            type="search"
            placeholder="e.g. llama or open-models"
            value={q}
            onChange={(e) => setParam('q', e.target.value)}
          />
        </div>
        <div className={`pb-field ${s.statusField}`}>
          <label className="pb-label" htmlFor="provider-status">
            Status
          </label>
          <select
            className="pb-input"
            id="provider-status"
            value={status}
            onChange={(e) => setParam('status', e.target.value === 'all' ? '' : e.target.value)}
          >
            <option value="all">All{count('all')}</option>
            <option value="active">Active{count('active')}</option>
            <option value="delisted">Delisted{count('delisted')}</option>
          </select>
        </div>
        {query.data && (
          <p className={s.readAt}>
            {readAtLabel(query.data, query.dataUpdatedAt)}{' '}
            <button
              type="button"
              className={s.linkButton}
              onClick={() => query.refetch()}
              disabled={query.isFetching}
            >
              {query.isFetching ? 'Refreshing…' : 'Refresh'}
            </button>
          </p>
        )}
      </search>

      <QueryState query={query}>
        {({ providers }) => {
          if (providers.length === 0) return <EmptyDirectory />
          const shown = filterProviders(providers, q, status)
          return (
            <>
              <p className="pb-visually-hidden" role="status">
                {shown.length} of {providers.length} providers shown.
              </p>
              {shown.length === 0 ? (
                <div className={s.empty}>
                  <h2 className="pb-card__title">No providers match these filters</h2>
                  <p className={s.muted}>Try another name or model, or show every status.</p>
                  <button
                    type="button"
                    className="pb-btn pb-btn--secondary pb-btn--sm"
                    onClick={() => setParams({}, { replace: true })}
                  >
                    Clear filters
                  </button>
                </div>
              ) : (
                <ProviderTable providers={shown} />
              )}
            </>
          )
        }}
      </QueryState>

      <p className={s.note}>
        Past payments keep the name and account the provider had when it was paid. This page always
        shows current records.
      </p>
    </Page>
  )
}

/** Live mode with an empty `agent-index`: no provider has been admitted yet. */
function EmptyDirectory() {
  return (
    <div className={s.empty}>
      <h2 className="pb-card__title">No providers admitted yet</h2>
      <p className={s.muted}>
        The operator admits a provider by writing its records under{' '}
        <span className="mono">{PROVIDERS_NAME}</span> and adding its label to the{' '}
        <span className="mono">agent-index</span> record there. That record is empty right now.
      </p>
      <ExtLink href={ENS_APP_PROVIDERS}>View {PROVIDERS_NAME} in the ENS app</ExtLink>
    </div>
  )
}

function ProviderTable({ providers }: { providers: ProviderEntry[] }) {
  return (
    <div className={s.tableBox}>
      <table className={s.table}>
        <caption className="pb-visually-hidden">
          Approved providers and their current records
        </caption>
        <thead>
          <tr>
            <th scope="col">ENS name</th>
            <th scope="col">Endpoint</th>
            <th scope="col">Models</th>
            <th scope="col">Hedera account</th>
            <th scope="col">Status</th>
          </tr>
        </thead>
        <tbody>
          {providers.map((p) =>
            p.resolved ? (
              <ProviderRow key={p.name} provider={p} />
            ) : (
              <UnresolvedRow key={p.name} provider={p} />
            ),
          )}
        </tbody>
      </table>
    </div>
  )
}

const NotSet = () => <span className={s.muted}>Not set</span>

function NameCell({ name, context, unresolved }: NameCellProps) {
  return (
    <th scope="row">
      <div className={s.nameCell}>
        <EnsName name={name} unresolved={unresolved} />
        {context && <span className={s.context}>{context}</span>}
        <ExtLink className={s.small} href={ensExplorerName(name)}>
          ENS records
        </ExtLink>
      </div>
    </th>
  )
}

type NameCellProps = { name: string; context?: string | null; unresolved: boolean }

/** One name failed to resolve; the rest of the directory still shows. */
function UnresolvedRow({ provider: p }: { provider: ProviderUnresolved }) {
  return (
    <tr data-status="error">
      <NameCell name={p.name} unresolved />
      <td data-label="Records" colSpan={4}>
        <span className={s.stack}>
          <Chip tone="warning">Couldn't resolve</Chip>
          <span className={s.small}>{p.error}</span>
        </span>
      </td>
    </tr>
  )
}

function ProviderRow({ provider: p }: { provider: ProviderRecords }) {
  const delisted = p.status === 'delisted'
  return (
    <tr data-status={p.status}>
      <NameCell name={p.name} context={p.context} unresolved={delisted} />
      <td data-label="Endpoint">
        {p.endpoint ? (
          <span className={s.stack}>
            <span className={delisted ? `${s.url} ${s.struck}` : s.url}>{p.endpoint.url}</span>
            {p.endpoint.protocol && (
              <span className={s.small}>
                {PROTOCOLS[p.endpoint.protocol] ?? p.endpoint.protocol}
              </span>
            )}
          </span>
        ) : (
          <NotSet />
        )}
      </td>
      <td data-label="Models">
        {!p.models ? (
          <NotSet />
        ) : isUrl(p.models) ? (
          <ExtLink href={p.models}>Model manifest</ExtLink>
        ) : (
          p.models
        )}
      </td>
      <td data-label="Hedera account">
        {p.hederaAccount ? (
          <span className={s.stack}>
            <ExtLink className="pb-hash" href={hashscanAccount(p.hederaAccount)}>
              {p.hederaAccount}
            </ExtLink>
            <Link
              className={s.small}
              to={`/payments?provider=${encodeURIComponent(p.hederaAccount)}`}
            >
              Payments
            </Link>
          </span>
        ) : (
          <NotSet />
        )}
      </td>
      <td data-label="Status">
        <span className={s.stack}>
          {p.status === 'active' && <Chip tone="success">Active</Chip>}
          {p.status === 'delisted' && <Chip status="delisted" />}
          {p.status === 'unknown' && <Chip tone="neutral">No status</Chip>}
          {delisted && p.statusReason && <span className={s.reason}>{p.statusReason}</span>}
        </span>
      </td>
    </tr>
  )
}
