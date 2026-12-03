import { useQuery } from '@tanstack/react-query'
import { fetchDonor } from './api'

const POLL_MS = 30_000

export const useDonor = (ensName: string) =>
  useQuery({
    queryKey: ['donor', ensName],
    queryFn: ({ signal }) => fetchDonor(ensName, signal),
    enabled: ensName !== '',
    refetchInterval: POLL_MS,
  })
