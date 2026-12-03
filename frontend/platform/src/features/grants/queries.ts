import { useQuery } from '@tanstack/react-query'
import { IndexerError } from '../../integrations/indexer'
import { fetchGrant, fetchGrants } from './api'

const POLL_MS = 15_000

/** The indexer has no such grant; asking again will not change that. */
export const isNotFound = (error: unknown) => error instanceof IndexerError && error.status === 404

export const useGrants = () =>
  useQuery({ queryKey: ['grants'], queryFn: ({ signal }) => fetchGrants(signal) })

export const useGrant = (grantId: string) =>
  useQuery({
    queryKey: ['grant', grantId],
    queryFn: ({ signal }) => fetchGrant(grantId, signal),
    refetchInterval: (query) => (isNotFound(query.state.error) ? false : POLL_MS),
    // An unknown grant stays unknown; retry only transient failures.
    retry: (count, error) => !isNotFound(error) && count < 2,
  })
