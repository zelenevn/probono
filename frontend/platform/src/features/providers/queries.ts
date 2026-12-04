import { queryOptions } from '@tanstack/react-query'
import { listProviders } from '../../integrations/ens'

// Always live, also with VITE_MOCKS=1: the ENS records are real on Sepolia, and the ENS prize
// asks for a directory resolved live with no hard-coded values. Fixtures stay for unit tests.
export const providersQuery = queryOptions({
  queryKey: ['providers'],
  queryFn: listProviders,
  staleTime: 60_000,
})
