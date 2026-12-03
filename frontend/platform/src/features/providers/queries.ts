import { queryOptions } from '@tanstack/react-query'
import { listProviders } from '../../integrations/ens'
import { env } from '../../integrations/env'
import { providerFixtures } from './fixtures'

// MSW cannot intercept viem's JSON-RPC batches cleanly, so previews switch to fixtures here.
export const providersQuery = queryOptions({
  queryKey: ['providers'],
  queryFn: () => (env.mocks ? Promise.resolve(providerFixtures) : listProviders()),
  staleTime: 60_000,
})
