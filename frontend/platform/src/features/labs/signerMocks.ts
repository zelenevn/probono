import { type HttpHandler, HttpResponse, http } from 'msw'
import { sampleConfig } from '../../integrations/mocks'
import { sampleGrantDetail } from '../grants/fixtures'
import { sampleSignerGrant } from './signerSample'

// The policy signer's GET /grants/{id} for the sample grants, replayed by MSW when VITE_MOCKS=1.
// Grant 0163 is left out on purpose: the signer answers 404 unknown_grant for it, as for a
// grant it did not open, so the lab page shows its feed-only fallback.

const UNKNOWN = new Set(['0163'])

export const handlers: HttpHandler[] = [
  http.get(`${sampleConfig.policySigner.url}/grants/:grantId`, ({ params }) => {
    const id = String(params.grantId)
    const g = sampleGrantDetail(id)
    // Other grants (the lab workspace's) are answered by later handlers.
    if (!g && !UNKNOWN.has(id)) return undefined
    if (!g || UNKNOWN.has(id))
      return HttpResponse.json(
        { error: 'unknown_grant', detail: `This signer did not open grant ${id}.` },
        { status: 404 },
      )
    return HttpResponse.json(sampleSignerGrant(g))
  }),
]
