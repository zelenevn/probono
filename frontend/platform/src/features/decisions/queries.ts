import { useQuery } from '@tanstack/react-query'
import { fetchDecision } from './api'

export const useDecision = (decisionId: string) =>
  useQuery({
    queryKey: ['decision', decisionId],
    queryFn: ({ signal }) => fetchDecision(decisionId, signal),
    // An approved swap may still be executing: poll until its result is recorded.
    refetchInterval: (query) => {
      const data = query.state.data
      return data &&
        data.verdict === 'approved' &&
        data.swap === null &&
        data.action.startsWith('swap')
        ? 15_000
        : false
    },
  })
