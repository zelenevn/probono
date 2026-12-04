import { useQuery, useQueryClient } from '@tanstack/react-query'
import { fetchDecisionDetail, fetchDecisionList, isNotFound } from './source'

export { isNotFound }

/** Decisions are read live from HCS; both the page and the donor list poll every 10 s (T18). */
export const DECISION_POLL_MS = 10_000

export const useDecision = (decisionId: string) => {
  const client = useQueryClient()
  return useQuery({
    queryKey: ['decision', decisionId],
    queryFn: ({ signal }) => fetchDecisionDetail(client, decisionId, signal),
    // A decision not on the feed yet may be posted by the donor's agent: keep polling, but
    // retry only transient failures.
    refetchInterval: DECISION_POLL_MS,
    retry: (count, error) => !isNotFound(error) && count < 2,
  })
}

/** Every decision, or one donor's when `donor` is set, newest first. */
export const useDecisions = (donor: string | null) => {
  const client = useQueryClient()
  return useQuery({
    queryKey: ['decisions', donor],
    queryFn: ({ signal }) => fetchDecisionList(client, donor, signal),
    refetchInterval: DECISION_POLL_MS,
  })
}
