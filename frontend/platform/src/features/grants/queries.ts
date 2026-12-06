import { queryOptions, useQuery, useQueryClient } from '@tanstack/react-query'
import { fetchGrantDetail, fetchGrantList, isNotFound } from './source'

export { isNotFound }

/** The list polls every 15 seconds and an open grant page every 5 (T16). */
export const LIST_POLL_MS = 15_000
export const GRANT_POLL_MS = 5_000

export const grantsQuery = queryOptions({
  queryKey: ['grants'],
  queryFn: ({ client, signal }) => fetchGrantList(client, signal),
  refetchInterval: LIST_POLL_MS,
})

export const useGrants = () => useQuery(grantsQuery)

export const useGrant = (grantId: string) => {
  const client = useQueryClient()
  return useQuery({
    queryKey: ['grant', grantId],
    queryFn: ({ signal }) => fetchGrantDetail(client, grantId, signal),
    refetchInterval: (query) => (isNotFound(query.state.error) ? false : GRANT_POLL_MS),
    // An unknown grant stays unknown; retry only transient failures.
    retry: (count, error) => !isNotFound(error) && count < 2,
  })
}
