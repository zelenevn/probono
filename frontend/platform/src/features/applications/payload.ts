import { HEDERA_NETWORK } from '../../shared/wallet/types'
import {
  type ApplicationRole,
  buildApplicationMessage,
  formHash,
  MESSAGE_TTL_MS,
  newNonce,
} from './message'

/** Form contents as submitted: every field a trimmed string. */
export type ApplicationFormData = Record<string, string>

/**
 * What the applicant sends. `message` is the exact text the wallet signed, `signatureMap` the
 * HIP-820 result (base64 protobuf SignatureMap), `accountId` the signing account.
 */
export type ApplicationPayload = {
  role: ApplicationRole
  form: ApplicationFormData
  message: string
  signatureMap: string
  accountId: string
}

export type DraftApplication = {
  role: ApplicationRole
  form: ApplicationFormData
  ensName: string
  agentAccount: string
  accountId: string
  domain: string
  now?: Date
  nonce?: string
}

/** Trims every value, so what is hashed is what is sent. */
export const cleanForm = (form: Record<string, string>): ApplicationFormData =>
  Object.fromEntries(Object.entries(form).map(([key, value]) => [key, value.trim()]))

/** The message to sign for this application. */
export async function applicationMessage(draft: DraftApplication): Promise<string> {
  const issuedAt = draft.now ?? new Date()
  return buildApplicationMessage({
    domain: draft.domain,
    role: draft.role,
    ensName: draft.ensName,
    applicantAccount: draft.accountId,
    agentAccount: draft.agentAccount,
    network: HEDERA_NETWORK,
    formHash: await formHash(draft.form),
    nonce: draft.nonce ?? newNonce(),
    issuedAt,
    expiresAt: new Date(issuedAt.getTime() + MESSAGE_TTL_MS),
  })
}

export const toPayload = (
  draft: Pick<DraftApplication, 'role' | 'form' | 'accountId'>,
  message: string,
  signatureMap: string,
): ApplicationPayload => ({
  role: draft.role,
  form: draft.form,
  message,
  signatureMap,
  accountId: draft.accountId,
})

/** Pretty JSON for the "Copy application" button: an admin can process it by hand. */
export const payloadText = (payload: ApplicationPayload) => JSON.stringify(payload, null, 2)
