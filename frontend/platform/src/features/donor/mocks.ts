import { type HttpHandler, HttpResponse, http } from 'msw'
import { env } from '../../integrations/env'
import { sampleDonor } from './fixtures'

// Sample responses for this feature, replayed by MSW when VITE_MOCKS=1.
export const handlers: HttpHandler[] = [
  http.get(`${env.indexerUrl}/donors/:ensName`, ({ params }) =>
    params.ensName === sampleDonor.ensName
      ? HttpResponse.json(sampleDonor)
      : HttpResponse.json({ error: 'not_found' }, { status: 404 }),
  ),
]
