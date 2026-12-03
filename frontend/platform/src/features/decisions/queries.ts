import { useQuery } from '@tanstack/react-query'
import { IndexerError } from '../../integrations/indexer'
import { fetchDecision } from './api'

/** The indexer has no record under this key: a definitive miss, not worth retrying. */
export const isNotFound = (error: unknown) => error instanceof IndexerError && error.status === 404

export const useDecision = (decisionId: string) =>
  useQuery({
    queryKey: ['decision', decisionId],
    queryFn: ({ signal }) => fetchDecision(decisionId, signal),
    retry: (count, error) => !isNotFound(error) && count < 2,
    // An approved swap may still be executing: poll until its result is recorded.
    refetchInterval: (query) => {
      const data = query.state.data
      return data &&
        !isNotFound(query.state.error) &&
        data.verdict === 'approved' &&
        data.swap === null &&
        data.action.startsWith('swap')
        ? 15_000
        : false
    },
  })
