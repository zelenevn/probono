import { useQuery } from '@tanstack/react-query'
import { platformApiConfigured } from '../../integrations/platform'
import { type ApplicationSummary, fetchApplications } from '../applications/api'

// The connected wallet's donor name, from its applications on the platform API. Every donor name
// is reviewed by a person before it is issued; nothing here approves one.

export type DonorName =
  | { state: 'loading' }
  /** The applications cannot be listed (no platform API, or it failed): offer the apply page. */
  | { state: 'unknown' }
  | { state: 'none'; rejected: ApplicationSummary | null }
  | { state: 'review'; application: ApplicationSummary }
  | { state: 'issued'; application: ApplicationSummary }

/** Issued wins over under review, which wins over none. Lists come newest first. */
export function donorNameOf(apps: ApplicationSummary[]): DonorName {
  const donor = apps.filter((a) => a.role === 'donor')
  const issued = donor.find((a) => a.status === 'name_issued')
  if (issued) return { state: 'issued', application: issued }
  const pending = donor.find((a) => a.status === 'submitted' || a.status === 'approved')
  if (pending) return { state: 'review', application: pending }
  return { state: 'none', rejected: donor.find((a) => a.status === 'rejected') ?? null }
}

export function useDonorName(account: string | null): DonorName {
  // The same query as useMyApplications, but read afresh on every mount: an application sent a
  // moment ago on /donor/apply must show as under review here, not after the 10 s stale time.
  const query = useQuery({
    queryKey: ['applications', account],
    queryFn: ({ signal }) => fetchApplications(account ?? '', signal),
    enabled: account !== null && platformApiConfigured(),
    staleTime: 0,
    retry: 1,
  })
  if (account === null || !platformApiConfigured()) return { state: 'unknown' }
  if (query.data) return donorNameOf(query.data)
  return query.isError ? { state: 'unknown' } : { state: 'loading' }
}

/** Where "Get a donor name" leads after a gift: the apply page names the grant. */
export const donorApplyPath = (grantId?: string) =>
  grantId ? `/donor/apply?from=grant&grant=${encodeURIComponent(grantId)}` : '/donor/apply'
