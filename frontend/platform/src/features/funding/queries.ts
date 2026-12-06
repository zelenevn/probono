import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { networkFrom, usePlatformConfig } from '../../integrations/platform'
import { useGrants } from '../grants/queries'
import { fetchGrantDetail } from '../grants/source'
import { hasLedger } from './contributions'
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

/**
 * The grant list with each grant's ledger rows, for "Your giving". Live grants carry them already;
 * sample list entries (VITE_MOCKS=1) are summaries, so their details are read like a grant page.
 */
export function useGrantsWithLedgers() {
  const client = useQueryClient()
  const list = useGrants()
  const summaries = (list.data?.grants ?? []).filter((g) => !hasLedger(g))
  const details = useQueries({
    queries: summaries.map((g) => ({
      queryKey: ['grant', g.id],
      queryFn: ({ signal }: { signal: AbortSignal }) => fetchGrantDetail(client, g.id, signal),
      staleTime: 60_000,
    })),
  })
  const byId = new Map(details.flatMap((d) => (d.data ? [[d.data.id, d.data] as const] : [])))
  const pending = details.some((d) => d.isPending)
  const grants = list.data?.grants.map((g) => byId.get(g.id) ?? g) ?? []
  return { list, grants, pending }
}
