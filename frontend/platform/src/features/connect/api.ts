import { z } from 'zod'
import { platformUrl, ServiceError, serviceJson } from '../../integrations/platform'

// The platform API's pairings (backend/platform-api/src/pairings.ts). An agent starts one with
// `probono connect`, prints the link to /connect/<code>, and polls it; this page reads it, creates
// the agent's account with the wallet, and attaches the account and the name application.
//   GET  /pairings/{code}               → the pairing
//   POST /pairings/{code}/account       { accountId }     → the pairing, account_created
//   POST /pairings/{code}/application   { applicationId } → the pairing, applied

export const PAIRING_ROLES = ['lab', 'donor', 'provider', 'buyer'] as const
export type PairingRole = (typeof PAIRING_ROLES)[number]

export const pairingStatus = z.enum([
  'waiting',
  'account_created',
  'applied',
  'name_issued',
  'expired',
])
export type PairingStatus = z.infer<typeof pairingStatus>

const account = z.string().regex(/^\d+\.\d+\.\d+$/)

export const pairing = z.object({
  code: z.string(),
  role: z.enum(PAIRING_ROLES),
  agentPublicKey: z.string().regex(/^[0-9a-f]{64}$/),
  fingerprint: z.string().regex(/^[0-9a-f]{4}(-[0-9a-f]{4}){3}$/),
  status: pairingStatus,
  accountId: account.nullable(),
  ownerAccount: account.nullable(),
  applicationId: z.string().nullable(),
  ensName: z.string().nullable(),
  createdAt: z.string(),
  expiresAt: z.string(),
})
export type Pairing = z.infer<typeof pairing>

/** The code alphabet: digits and capitals without 0, 1, I and O. */
const CODE = /^([23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4})-?([23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4})$/

/** `7f3k-q2xm`, ` 7F3KQ2XM ` → `7F3K-Q2XM`; anything else → null. Same rule as the service. */
export function normalizeCode(text: string): string | null {
  const match = CODE.exec(text.trim().toUpperCase())
  return match ? `${match[1]}-${match[2]}` : null
}

const path = (code: string, rest = '') =>
  platformUrl(`/pairings/${encodeURIComponent(code)}${rest}`)

export const fetchPairing = (code: string, signal?: AbortSignal) =>
  serviceJson(path(code), pairing, { signal })

export const attachAccount = (code: string, accountId: string) =>
  serviceJson(path(code, '/account'), pairing, { body: { accountId } })

export const attachApplication = (code: string, applicationId: string) =>
  serviceJson(path(code, '/application'), pairing, { body: { applicationId } })

/** Plain words for the pairing error codes; the service's own detail follows where it helps. */
export function pairingErrorText(error: unknown): string {
  if (!(error instanceof ServiceError))
    return error instanceof Error ? error.message : String(error)
  switch (error.code) {
    case 'pairing_unknown':
      return 'There is no connection with this code. Check the link, or run the command again for a new one.'
    case 'pairing_expired':
      return 'This code has expired: codes last 15 minutes. Run the command again for a new link.'
    case 'pairing_state':
      return `This connection has already moved on: ${error.message}`
    case 'account_mismatch':
      return `The service did not accept the account: ${error.message}`
    case 'application_mismatch':
      return `The service did not link the application: ${error.message}`
    case 'payload_invalid':
      return `The request was refused: ${error.message}`
    default:
      if (error.status === 502)
        return 'The service could not read the Mirror Node just now. This is not your fault; try again in a moment.'
      return error.message || 'The service did not answer as expected.'
  }
}
