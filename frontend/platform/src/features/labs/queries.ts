import { useQuery, useQueryClient } from '@tanstack/react-query'
import { fetchLabUsage } from './usageSource'

const POLL_MS = 30_000

/** A lab's grants with the policy signer's figures, polled while the page is open. */
export const useLabUsage = (ensName: string) => {
  const client = useQueryClient()
  return useQuery({
    queryKey: ['lab-usage', ensName],
    queryFn: ({ signal }) => fetchLabUsage(client, ensName, signal),
    enabled: ensName !== '',
    refetchInterval: POLL_MS,
  })
}
