import { HttpResponse, http } from 'msw'
import { env } from '../integrations/env'
import { sampleGrant } from './fixtures'

const api = (path: string) => `${env.indexerUrl}${path}`
const {
  task,
  grantAccount,
  refunded,
  fundingDeadline,
  spendingDeadline,
  payments,
  report,
  ...summary
} = sampleGrant

export const handlers = [
  http.get(api('/grants'), () => HttpResponse.json([summary])),
  http.get(api('/grants/:grantId'), ({ params }) =>
    params.grantId === sampleGrant.id
      ? HttpResponse.json(sampleGrant)
      : HttpResponse.json({ error: 'not_found' }, { status: 404 }),
  ),
]
