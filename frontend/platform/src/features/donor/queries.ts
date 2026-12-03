import { useQuery } from '@tanstack/react-query'
import { isNotFound } from '../decisions/queries'
import { fetchDonor } from './api'

const POLL_MS = 30_000

export const useDonor = (ensName: string) =>
  useQuery({
    queryKey: ['donor', ensName],
    queryFn: ({ signal }) => fetchDonor(ensName, signal),
    enabled: ensName !== '',
    // An unknown donor stays unknown: no retries and no polling after a 404.
    retry: (count, error) => !isNotFound(error) && count < 2,
    refetchInterval: (query) => (isNotFound(query.state.error) ? false : POLL_MS),
  })
