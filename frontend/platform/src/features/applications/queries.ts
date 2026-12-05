import { useQuery } from '@tanstack/react-query'
import { platformApiConfigured, ServiceError } from '../../integrations/platform'
import { fetchApplication, fetchApplications, isFinalStatus } from './api'

export const STATUS_POLL_MS = 15_000

const notFound = (error: unknown) => error instanceof ServiceError && error.status === 404

/** One application, polled every 15 s until it is name_issued or rejected. */
export const useApplication = (id: string | null) =>
  useQuery({
    queryKey: ['application', id],
    queryFn: ({ signal }) => fetchApplication(id ?? '', signal),
    enabled: id !== null,
    refetchInterval: (query) => {
      const status = query.state.data?.status
      if (status && isFinalStatus(status)) return false
      return notFound(query.state.error) ? false : STATUS_POLL_MS
    },
    retry: (count, error) => !notFound(error) && count < 2,
  })

/**
 * Applications signed by the connected wallet, newest first. Only the platform API lists them:
 * the Worker fallback (/api/applications) stores nothing and accepts POST only.
 */
export const useMyApplications = (account: string | null) =>
  useQuery({
    queryKey: ['applications', account],
    queryFn: ({ signal }) => fetchApplications(account ?? '', signal),
    enabled: account !== null && platformApiConfigured(),
    retry: 1,
  })
