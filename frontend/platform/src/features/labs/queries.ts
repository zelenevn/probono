import { useQuery } from '@tanstack/react-query'
import { IndexerError } from '../../integrations/indexer'
import { fetchLabUsage } from './api'

const POLL_MS = 30_000

export const isNotFound = (error: unknown) => error instanceof IndexerError && error.status === 404

export const useLabUsage = (ensName: string) =>
  useQuery({
    queryKey: ['lab-usage', ensName],
    queryFn: ({ signal }) => fetchLabUsage(ensName, signal),
    refetchInterval: (query) => (isNotFound(query.state.error) ? false : POLL_MS),
    // An unknown name stays unknown; retry only transient failures.
    retry: (count, error) => !isNotFound(error) && count < 2,
  })
