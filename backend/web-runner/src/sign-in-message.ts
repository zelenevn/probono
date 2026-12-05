import { HttpError } from './errors.ts'

export const SIGN_IN_TITLE = 'Probono sign-in'
export const SIGN_IN_NETWORK = 'hedera:testnet'
export const SIGN_IN_VERSION = '1'
export const MAX_SPAN_MS = 10 * 60_000
export const CLOCK_SKEW_MS = 60_000

export type SignInRules = { allowedDomains: readonly string[]; now: number }

export type CheckedSignIn = { domain: string; nonce: string; expiresAt: number }

const ascii = /^[\x20-\x7e\n]*$/
const firstLine = /^(\S+) wants you to [\x20-\x7e]+ with your Hedera account:$/
const fieldLine = /^([A-Za-z][A-Za-z -]*[A-Za-z]): ([\x21-\x7e][\x20-\x7e]*)$/
const noncePattern = /^[A-Za-z0-9]{8,128}$/
const isoTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/
const requiredFields = ['Network', 'Version', 'Nonce', 'Issued At', 'Expiration Time']

function invalid(detail: string): never {
  throw new HttpError(400, 'message_invalid', detail)
}

function expired(detail: string): never {
  throw new HttpError(400, 'message_expired', detail)
}

function fieldsOf(lines: string[]): Map<string, string> {
  const fields = new Map<string, string>()
  for (const line of lines) {
    const match = fieldLine.exec(line)
    if (!match?.[1] || match[2] === undefined)
      invalid(`the line ${JSON.stringify(line)} is not Key: value`)
    if (fields.has(match[1])) invalid(`the text names ${match[1]} twice`)
    fields.set(match[1], match[2])
  }
  return fields
}

function timeOf(fields: Map<string, string>, name: string): number {
  const text = fields.get(name) ?? ''
  const at = isoTime.test(text) ? Date.parse(text) : Number.NaN
  if (Number.isNaN(at)) invalid(`${name} is not an ISO time in UTC`)
  return at
}

export function checkSignInMessage(
  message: string,
  accountId: string,
  rules: SignInRules,
): CheckedSignIn {
  if (!ascii.test(message)) invalid('the text must be plain ASCII lines')
  const lines = message.split('\n')
  const domain = firstLine.exec(lines[0] ?? '')?.[1]
  if (!domain) invalid('the first line must name the domain and the Hedera account')
  if (lines[1] !== accountId) invalid(`the second line must be the account ${accountId}`)
  if (lines[2] !== '' || lines[3] !== SIGN_IN_TITLE || lines[4] !== '') {
    invalid(`the title must be ${SIGN_IN_TITLE}`)
  }
  const fields = fieldsOf(lines.slice(5))
  const extra = [...fields.keys()].filter((name) => !requiredFields.includes(name))
  const missing = requiredFields.filter((name) => !fields.has(name))
  if (missing.length > 0) invalid(`the text has no ${missing.join(', ')}`)
  if (extra.length > 0) invalid(`the text has unknown lines: ${extra.join(', ')}`)
  if (!rules.allowedDomains.includes(domain)) invalid(`the domain ${domain} is not allowed`)
  if (fields.get('Network') !== SIGN_IN_NETWORK) invalid(`Network must be ${SIGN_IN_NETWORK}`)
  if (fields.get('Version') !== SIGN_IN_VERSION) invalid(`Version must be ${SIGN_IN_VERSION}`)
  const nonce = fields.get('Nonce') ?? ''
  if (!noncePattern.test(nonce)) invalid('Nonce must be 8 to 128 letters or digits')
  const issuedAt = timeOf(fields, 'Issued At')
  const expiresAt = timeOf(fields, 'Expiration Time')
  if (expiresAt <= issuedAt || expiresAt - issuedAt > MAX_SPAN_MS) {
    expired('Expiration Time must be after Issued At and at most 10 minutes later')
  }
  if (rules.now >= expiresAt) expired('the text has expired')
  if (issuedAt - rules.now > CLOCK_SKEW_MS) expired('the text is issued in the future')
  return { domain, nonce, expiresAt }
}
