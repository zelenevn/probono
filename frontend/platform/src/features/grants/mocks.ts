import { type HttpHandler, HttpResponse, http } from 'msw'
import { env } from '../../integrations/env'
import { type SampleGrant, sampleGrantDetail, sampleGrants } from './fixtures'

const api = (path: string) => `${env.indexerUrl}${path}`

/** The list endpoint returns only the summary fields. */
const summary = ({
  id,
  title,
  summary,
  field,
  lab,
  status,
  grantAccount,
  budget,
  raised,
  spent,
  refunded,
  donors,
  matchedPayments,
  fundingDeadline,
  spendingDeadline,
  closedAt,
  report,
}: SampleGrant) => ({
  id,
  title,
  summary,
  field,
  lab,
  status,
  grantAccount,
  budget,
  raised,
  spent,
  refunded,
  donors,
  matchedPayments,
  fundingDeadline,
  spendingDeadline,
  closedAt,
  report: report && {
    url: report.url,
    sha256: report.sha256,
    mediaType: report.mediaType,
    sizeBytes: report.sizeBytes,
  },
})

export const handlers: HttpHandler[] = [
  http.get(api('/grants'), () => HttpResponse.json(sampleGrants.map(summary))),
  http.get(api('/grants/:grantId'), ({ params }) => {
    const grant = sampleGrantDetail(String(params.grantId))
    return grant
      ? HttpResponse.json(grant)
      : HttpResponse.json({ error: 'not_found' }, { status: 404 })
  }),
]
