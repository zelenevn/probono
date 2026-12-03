import { useQuery } from '@tanstack/react-query'
import { ENS_PARENT, listProviders } from '../../integrations/ens'
import { ensExplorerName, hashscanAccount } from '../../shared/explorer'
import { PageHeader } from '../../shared/PageHeader'
import { QueryState } from '../../shared/QueryState'

export function ProvidersPage() {
  const query = useQuery({ queryKey: ['providers'], queryFn: listProviders, staleTime: 60_000 })
  return (
    <>
      <PageHeader
        title="Approved providers"
        lede={
          <>
            The allowlist is the set of ENS names under{' '}
            <span className="mono">providers.{ENS_PARENT}</span> on Sepolia, read live from the
            chain. Grants can pay only these accounts.
          </>
        }
      />
      <QueryState query={query}>
        {(providers) =>
          providers.length === 0 ? (
            <p>No providers are registered yet.</p>
          ) : (
            <ul>
              {providers.map((p) => (
                <li key={p.name}>
                  <a className="mono" href={ensExplorerName(p.name)}>
                    {p.name}
                  </a>
                  {p.hederaAccount && (
                    <>
                      {' · '}
                      <a className="mono" href={hashscanAccount(p.hederaAccount)}>
                        {p.hederaAccount}
                      </a>
                    </>
                  )}
                  {p.models && <> · {p.models}</>}
                </li>
              ))}
            </ul>
          )
        }
      </QueryState>
    </>
  )
}
