import type { ProviderRecords } from '../../integrations/ens'

export type StatusFilter = 'all' | 'active' | 'delisted'

export const parseStatusFilter = (value: string | null): StatusFilter =>
  value === 'active' || value === 'delisted' ? value : 'all'

/** Case-insensitive match on the ENS name, the models record and the endpoint. */
export function filterProviders(
  providers: ProviderRecords[],
  query: string,
  status: StatusFilter,
): ProviderRecords[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
  return providers.filter((p) => {
    if (status !== 'all' && p.status !== status) return false
    const haystack = [p.name, p.models, p.endpoint?.url].join(' ').toLowerCase()
    return terms.every((term) => haystack.includes(term))
  })
}
