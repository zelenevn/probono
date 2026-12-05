// The text an applicant signs with hedera_signMessage (HIP-820), in the shared signed-message
// format (shared/signing/message.ts), plus a hash that binds the exact form contents.
//
// A verifier rebuilds the form hash from the submitted `form`, checks the lines below, the
// expiry, a fresh nonce, and the signature against the account key on the Mirror Node.

import { canonicalJson, sha256Hex } from '../../shared/canonical'
import {
  buildSignedMessage,
  newNonce,
  parseSignedMessage,
  SIGNED_MESSAGE_TTL_MS,
} from '../../shared/signing/message'

export { canonicalJson, newNonce, sha256Hex }

export type ApplicationRole = 'lab' | 'donor' | 'provider'

export const MESSAGE_TITLE = 'Probono application'
/** How long a signed application stays valid. */
export const MESSAGE_TTL_MS = SIGNED_MESSAGE_TTL_MS

export type MessageFields = {
  /** Host the applicant is on, e.g. probono-platform.dadlidursl.workers.dev. */
  domain: string
  role: ApplicationRole
  /** Full requested ENS name, e.g. genomics-lab.labs.probono.eth. */
  ensName: string
  /** The connected wallet account that signs. */
  applicantAccount: string
  /** The agent account the name will point to; may differ from the applicant. */
  agentAccount: string
  /** CAIP-2 network, hedera:testnet. */
  network: string
  /** `sha256:<hex>` of the canonical (RFC 8785) form JSON. */
  formHash: string
  nonce: string
  issuedAt: Date
}

export const formHash = async (form: object) => `sha256:${await sha256Hex(canonicalJson(form))}`

/** Builds the message. Throws if any field would make it non-ASCII or break a line. */
export function buildApplicationMessage(fields: MessageFields): string {
  return buildSignedMessage({
    domain: fields.domain,
    purpose: 'sign a Probono application',
    accountId: fields.applicantAccount,
    title: MESSAGE_TITLE,
    lines: [
      ['Role', fields.role],
      ['Requested name', fields.ensName],
      ['Applicant account', fields.applicantAccount],
      ['Agent account', fields.agentAccount],
      ['Network', fields.network],
      ['Form hash', fields.formHash],
    ],
    nonce: fields.nonce,
    now: fields.issuedAt,
  })
}

/** Reads the fields back from a message, for checks and tests. Null when it is not one. */
export function parseApplicationMessage(text: string): Record<string, string> | null {
  const parsed = parseSignedMessage(text)
  return parsed?.title === MESSAGE_TITLE ? parsed.fields : null
}
