import { useQuery } from '@tanstack/react-query'
import { networkFrom, usePlatformConfig } from '../../integrations/platform'
import { grantHoldsUsdc, readWallet } from './mirror'

/** Network values for the dialog: from GET /config, else the built-in testnet constants. */
export function useNetwork() {
  const config = usePlatformConfig()
  return networkFrom(config.data)
}

export function useWalletBalances(accountId: string | null, usdcTokenId: string) {
  return useQuery({
    queryKey: ['funding', 'wallet', accountId, usdcTokenId],
    queryFn: ({ signal }) => readWallet(accountId as string, usdcTokenId, signal),
    enabled: accountId !== null,
    refetchInterval: 15_000,
  })
}

export function useGrantHoldsUsdc(grantAccount: string, usdcTokenId: string) {
  return useQuery({
    queryKey: ['funding', 'grant-usdc', grantAccount, usdcTokenId],
    queryFn: ({ signal }) => grantHoldsUsdc(grantAccount, usdcTokenId, signal),
    staleTime: 30_000,
  })
}
