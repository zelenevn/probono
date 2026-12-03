import { type HttpHandler, HttpResponse, http } from 'msw'
import { env } from '../../integrations/env'
import { sampleLabUsage } from './usageFixtures'

// Sample responses for this feature, replayed by MSW when VITE_MOCKS=1.
export const handlers: HttpHandler[] = [
  http.get(`${env.indexerUrl}/labs/:ensName/usage`, ({ params }) =>
    params.ensName === sampleLabUsage.lab.ensName
      ? HttpResponse.json(sampleLabUsage)
      : HttpResponse.json({ error: 'not_found' }, { status: 404 }),
  ),
]
