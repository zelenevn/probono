import { useQuery, useQueryClient } from '@tanstack/react-query'
import { networkFrom, usePlatformConfig } from '../../integrations/platform'
import { AccountNotFoundError, readAgentAccount } from '../owner/account'
import { fetchDonorActivity } from './source'

const POLL_MS = 30_000

/** The donor's funding and decisions from the request feed, polled while the page is open. */
export const useDonorActivity = (ensName: string) => {
  const client = useQueryClient()
  return useQuery({
    queryKey: ['donor-activity', ensName],
    queryFn: ({ signal }) => fetchDonorActivity(client, ensName, signal),
    enabled: ensName !== '',
    refetchInterval: POLL_MS,
  })
}

/** An agent account's key and its HBAR and USDC from the Mirror Node. */
export const useAgentAccount = (accountId: string | null) => {
  const usdc = networkFrom(usePlatformConfig().data).usdc
  return useQuery({
    queryKey: ['agent-account', accountId, usdc.tokenId],
    queryFn: ({ signal }) => readAgentAccount(accountId as string, signal, usdc.tokenId),
    enabled: accountId !== null,
    refetchInterval: POLL_MS,
    retry: (count, error) => !(error instanceof AccountNotFoundError) && count < 2,
  })
}
