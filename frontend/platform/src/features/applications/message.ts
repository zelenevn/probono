// The text an applicant signs with hedera_signMessage (HIP-820). Hedera has no sign-in
// standard, so the format follows EIP-4361 (Sign-In with Ethereum): plain ASCII lines that a
// person can read in the wallet, plus a hash that binds the exact form contents.
//
// A verifier rebuilds the form hash from the submitted `form`, checks the lines below, the
// expiry, a fresh nonce, and the signature against the account key on the Mirror Node.

export type ApplicationRole = 'lab' | 'donor'

export const MESSAGE_TITLE = 'Probono application'
export const MESSAGE_VERSION = '1'
/** How long a signed application stays valid. */
export const MESSAGE_TTL_MS = 10 * 60 * 1000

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
  /** `sha256:<hex>` of the canonical form JSON. */
  formHash: string
  nonce: string
  issuedAt: Date
  expiresAt: Date
}

/** JSON with object keys sorted at every level, so the same form always hashes the same. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value))
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, sortKeys((value as Record<string, unknown>)[key])]),
    )
  }
  return value
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

export const formHash = async (form: object) => `sha256:${await sha256Hex(canonicalJson(form))}`

/** 16 random bytes as hex. */
export function newNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

const ASCII = /^[\x20-\x7e\n]*$/

/** Builds the message. Throws if any field would make it non-ASCII or break a line. */
export function buildApplicationMessage(fields: MessageFields): string {
  const single = Object.entries(fields).filter(([, v]) => typeof v === 'string')
  for (const [key, value] of single) {
    if (!value || /[\r\n]/.test(value as string) || !ASCII.test(value as string))
      throw new Error(`Application message: ${key} must be a single line of ASCII text.`)
  }
  const text = [
    `${fields.domain} wants you to sign a Probono application with your Hedera account:`,
    fields.applicantAccount,
    '',
    MESSAGE_TITLE,
    '',
    `Role: ${fields.role}`,
    `Requested name: ${fields.ensName}`,
    `Applicant account: ${fields.applicantAccount}`,
    `Agent account: ${fields.agentAccount}`,
    `Network: ${fields.network}`,
    `Form hash: ${fields.formHash}`,
    `Version: ${MESSAGE_VERSION}`,
    `Nonce: ${fields.nonce}`,
    `Issued At: ${fields.issuedAt.toISOString()}`,
    `Expiration Time: ${fields.expiresAt.toISOString()}`,
  ].join('\n')
  if (!ASCII.test(text)) throw new Error('Application message must be ASCII.')
  return text
}

/** Reads the fields back from a message, for checks and tests. Null when it is not one. */
export function parseApplicationMessage(text: string): Record<string, string> | null {
  const lines = text.split('\n')
  if (lines[3] !== MESSAGE_TITLE) return null
  const fields: Record<string, string> = {}
  for (const line of lines.slice(5)) {
    const at = line.indexOf(': ')
    if (at > 0) fields[line.slice(0, at)] = line.slice(at + 2)
  }
  return fields
}
