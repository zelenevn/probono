import { type HttpHandler, HttpResponse, http } from 'msw'
import { env } from '../../integrations/env'
import { sampleDecisions } from './fixtures'

// Sample responses for this feature, replayed by MSW when VITE_MOCKS=1.
export const handlers: HttpHandler[] = [
  http.get(`${env.indexerUrl}/decisions`, () => HttpResponse.json(sampleDecisions)),
  http.get(`${env.indexerUrl}/decisions/:decisionId`, ({ params }) => {
    const found = sampleDecisions.find((d) => d.decisionId === params.decisionId)
    return found
      ? HttpResponse.json(found)
      : HttpResponse.json({ error: 'not_found' }, { status: 404 })
  }),
]
