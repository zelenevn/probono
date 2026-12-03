import { useQuery } from '@tanstack/react-query'
import { indexer } from '../../integrations/indexer'

const POLL_MS = 15_000

export const useGrants = () =>
  useQuery({ queryKey: ['grants'], queryFn: ({ signal }) => indexer.grants(signal) })

export const useGrant = (grantId: string) =>
  useQuery({
    queryKey: ['grant', grantId],
    queryFn: ({ signal }) => indexer.grant(grantId, signal),
    refetchInterval: POLL_MS,
  })
