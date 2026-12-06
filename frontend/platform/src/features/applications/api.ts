import { z } from 'zod'
import { env } from '../../integrations/env'
import { ServiceError, serviceJson } from '../../integrations/platform'

// Applications on the platform API (VITE_PLATFORM_API_URL), or the platform Worker's
// /api/applications when that is not set. The contract is fixed with the backend:
//   POST /applications                 → 201 { id, status }
//   GET  /applications/{id}            → the full application
//   GET  /applications?account=0.0.x   → { applications: [{ id, role, status, ensName, submittedAt }] }
// Errors are { error, detail }; each known code has its own text below.

export const applicationsBase = (): string =>
  env.platformApiUrl ? `${env.platformApiUrl}/applications` : '/api/applications'

const entityId = z.string().regex(/^\d+\.\d+\.\d+$/)
const isoDate = z.iso.datetime({ offset: true })

export const applicationRole = z.enum(['lab', 'donor', 'provider'])
export const applicationStatus = z.enum(['submitted', 'approved', 'name_issued', 'rejected'])
export type ApplicationStatus = z.infer<typeof applicationStatus>

/** No more changes after these: polling stops. */
export const isFinalStatus = (status: ApplicationStatus) =>
  status === 'name_issued' || status === 'rejected'

export const submitAnswer = z.object({ id: z.string().min(1), status: applicationStatus })
export type SubmitAnswer = z.infer<typeof submitAnswer>

export const applicationRecord = z.object({
  id: z.string(),
  role: applicationRole,
  status: applicationStatus,
  ensName: z.string(),
  label: z.string(),
  agentAccount: entityId,
  ownerAccount: entityId,
  ownerKeyOnAgentAccount: z.boolean().nullable().optional(),
  form: z.record(z.string(), z.string()),
  submittedAt: isoDate,
  approvedAt: isoDate.nullable(),
  nameIssuedAt: isoDate.nullable(),
  rejectedAt: isoDate.nullable(),
  rejectionReason: z.string().nullable(),
  ensTransaction: z.string().nullable(),
})
export type ApplicationRecord = z.infer<typeof applicationRecord>

export const applicationSummary = applicationRecord.pick({
  id: true,
  role: true,
  status: true,
  ensName: true,
  submittedAt: true,
})
export type ApplicationSummary = z.infer<typeof applicationSummary>

export const applicationList = z.object({ applications: z.array(applicationSummary) })

export const fetchApplication = (id: string, signal?: AbortSignal) =>
  serviceJson(`${applicationsBase()}/${encodeURIComponent(id)}`, applicationRecord, { signal })

export const fetchApplications = (account: string, signal?: AbortSignal) =>
  serviceJson(`${applicationsBase()}?account=${encodeURIComponent(account)}`, applicationList, {
    signal,
  }).then((list) => list.applications)

/** What to show for each error code of POST /applications. */
export const APPLICATION_ERRORS: Record<string, string> = {
  payload_invalid:
    'The application was put together incorrectly. Reload the page, then sign and submit again.',
  message_invalid:
    'The signed text was not what the service expected. Reload the page, then sign and submit again.',
  message_expired: 'Your signature has expired. Sign the application again.',
  nonce_reused: 'This application has already been sent. Look for it under "Your applications".',
  account_unknown: 'The applicant or agent account does not exist on Hedera testnet.',
  signature_invalid: 'The signature does not match the key of your wallet account.',
  name_taken: 'This name is already taken. Choose another name.',
  too_many_applications: 'Too many applications from this account. Try again later.',
}

/** Plain-English text for a failed application request. */
export function applicationErrorText(error: unknown): string {
  if (!(error instanceof ServiceError)) {
    return error instanceof Error && error.message ? error.message : 'Something went wrong.'
  }
  const known = APPLICATION_ERRORS[error.code]
  if (known) return known
  if (error.status === null) return 'The application service could not be reached. Try again.'
  if (error.status === 502)
    return 'The application service could not check the name or the account right now. This is not your fault; try again.'
  if (error.status >= 500) return 'The application service had a problem on its side. Try again.'
  return error.message
}
