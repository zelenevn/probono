import { queryOptions } from '@tanstack/react-query'
import { fetchPaymentsPage } from './source'

export const PAYMENTS_POLL_MS = 5_000

// Always live, also with VITE_MOCKS=1: payments and receipts are public testnet records, like the
// provider directory. MSW has no handler for the indexer's /payments and /receipts or for the
// Mirror Node, and lets unhandled requests through.
export const paymentsQuery = queryOptions({
  queryKey: ['payments'],
  queryFn: ({ client, signal }) => fetchPaymentsPage(client, signal),
  refetchInterval: PAYMENTS_POLL_MS,
  staleTime: PAYMENTS_POLL_MS,
})
