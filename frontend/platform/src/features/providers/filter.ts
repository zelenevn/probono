import type { ProviderEntry } from '../../integrations/ens'

export type StatusFilter = 'all' | 'active' | 'delisted'

export const parseStatusFilter = (value: string | null): StatusFilter =>
  value === 'active' || value === 'delisted' ? value : 'all'

/**
 * Case-insensitive match on the ENS name, the models record and the endpoint. A name that did
 * not resolve has no status, so it shows only under `all`.
 */
export function filterProviders(
  providers: ProviderEntry[],
  query: string,
  status: StatusFilter,
): ProviderEntry[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
  return providers.filter((p) => {
    if (status !== 'all' && (!p.resolved || p.status !== status)) return false
    const haystack = (p.resolved ? [p.name, p.models, p.endpoint?.url] : [p.name])
      .join(' ')
      .toLowerCase()
    return terms.every((term) => haystack.includes(term))
  })
}
