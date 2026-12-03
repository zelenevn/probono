import { useQuery } from '@tanstack/react-query'
import { useSearchParams } from 'react-router'
import { ENS_PARENT, type ProviderRecords } from '../../integrations/ens'
import { ensExplorerName, hashscanAccount } from '../../shared/explorer'
import { QueryState } from '../../shared/QueryState'
import { Chip } from '../../shared/ui/Chip'
import { EnsName } from '../../shared/ui/EnsName'
import { ExtLink } from '../../shared/ui/ExtLink'
import { Page } from '../../shared/ui/Page'
import { filterProviders, parseStatusFilter, type StatusFilter } from './filter'
import s from './ProvidersPage.module.css'
import { providersQuery } from './queries'

const PROTOCOLS: Record<string, string> = { openai: 'OpenAI-compatible', http: 'HTTP' }
const isUrl = (value: string) => /^https?:\/\//i.test(value)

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
    query.data ? ` (${st === 'all' ? all.length : all.filter((p) => p.status === st).length})` : ''

  return (
    <Page className={s.page}>
      <div className={s.intro}>
        <h1 className="pb-title">Providers</h1>
        <p className={s.lede}>
          Labs can only pay providers listed here. Each row is read live from the provider's ENS
          records on Sepolia.
        </p>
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
            {query.data.blockNumber === null
              ? 'Sample data, not read from Sepolia.'
              : `Read from Sepolia block ${query.data.blockNumber.toLocaleString('en-US')} at ${utcTime(query.dataUpdatedAt)} UTC.`}{' '}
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
                  <h2 className={s.emptyTitle}>No providers match these filters</h2>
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

const utcTime = (ms: number) =>
  new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'UTC' })

function EmptyDirectory() {
  return (
    <div className={s.empty}>
      <h2 className={s.emptyTitle}>No providers are listed yet</h2>
      <p className={s.muted}>
        A provider appears here as soon as its name is published under{' '}
        <span className="mono">providers.{ENS_PARENT}</span> on Sepolia, with no redeploy. Until
        then, grants cannot pay any provider.
      </p>
      <ExtLink href={ensExplorerName(`providers.${ENS_PARENT}`)}>
        View providers.{ENS_PARENT} in the ENS explorer
      </ExtLink>
    </div>
  )
}

function ProviderTable({ providers }: { providers: ProviderRecords[] }) {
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
          {providers.map((p) => (
            <ProviderRow key={p.name} provider={p} />
          ))}
        </tbody>
      </table>
    </div>
  )
}

const NotSet = () => <span className={s.muted}>Not set</span>

function ProviderRow({ provider: p }: { provider: ProviderRecords }) {
  const delisted = p.status === 'delisted'
  return (
    <tr data-status={p.status}>
      <th scope="row">
        <div className={s.nameCell}>
          <EnsName name={p.name} unresolved={delisted} />
          {p.context && <span className={s.context}>{p.context}</span>}
          <ExtLink className={s.small} href={ensExplorerName(p.name)}>
            ENS records
          </ExtLink>
        </div>
      </th>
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
          <ExtLink className="pb-hash" href={hashscanAccount(p.hederaAccount)}>
            {p.hederaAccount}
          </ExtLink>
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
