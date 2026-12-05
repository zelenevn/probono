import { HttpError } from './errors.ts'

export const SIGN_IN_TITLE = 'Probono sign-in'
export const SIGN_IN_NETWORK = 'hedera:testnet'
export const SIGN_IN_VERSION = '1'
export const MAX_SPAN_MS = 10 * 60_000
export const CLOCK_SKEW_MS = 60_000

export type SignInRules = { allowedDomains: readonly string[]; now: number }

export type CheckedSignIn = { domain: string; nonce: string; expiresAt: number }

export type SignInFields = {
  domain: string
  accountId: string
  nonce: string
  issuedAt: string
  expiresAt: string
}

type Slot = keyof SignInFields

const template: readonly (readonly [string, Slot | null, string])[] = [
  ['', 'domain', ' wants you to sign in to Probono with your Hedera account:'],
  ['', 'accountId', ''],
  ['', null, ''],
  [SIGN_IN_TITLE, null, ''],
  ['', null, ''],
  [`Network: ${SIGN_IN_NETWORK}`, null, ''],
  [`Version: ${SIGN_IN_VERSION}`, null, ''],
  ['Nonce: ', 'nonce', ''],
  ['Issued At: ', 'issuedAt', ''],
  ['Expiration Time: ', 'expiresAt', ''],
]

const ascii = /^[\x20-\x7e\n]*$/
const slotPatterns: Record<Slot, RegExp> = {
  domain: /^[A-Za-z0-9.-]+(?::[0-9]{1,5})?$/,
  accountId: /^0\.0\.[0-9]+$/,
  nonce: /^[0-9a-f]{32}$/,
  issuedAt: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
  expiresAt: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
}

export function buildSignInText(fields: SignInFields): string {
  return template
    .map(([before, slot, after]) => `${before}${slot ? fields[slot] : ''}${after}`)
    .join('\n')
}

function invalid(detail: string): never {
  throw new HttpError(400, 'message_invalid', detail)
}

function expired(detail: string): never {
  throw new HttpError(400, 'message_expired', detail)
}

function slotValue(line: string, before: string, after: string): string | null {
  if (line.length < before.length + after.length) return null
  if (!line.startsWith(before) || !line.endsWith(after)) return null
  return line.slice(before.length, line.length - after.length)
}

function parseSignInText(message: string): SignInFields {
  if (!ascii.test(message)) invalid('the text must be plain ASCII lines')
  const lines = message.split('\n')
  if (lines.length !== template.length) {
    invalid(`the text must have exactly ${template.length} lines, in the order of the sign-in text`)
  }
  const fields: Partial<SignInFields> = {}
  template.forEach(([before, slot, after], at) => {
    const line = lines[at] ?? ''
    if (!slot) {
      if (line !== before) invalid(`line ${at + 1} must be ${JSON.stringify(before)}`)
      return
    }
    const value = slotValue(line, before, after)
    if (value === null || !slotPatterns[slot].test(value)) {
      invalid(`line ${at + 1} does not match the sign-in text`)
    }
    fields[slot] = value
  })
  return fields as SignInFields
}

function timeOf(text: string, name: string): number {
  const at = Date.parse(text)
  if (Number.isNaN(at) || new Date(at).toISOString() !== text) {
    invalid(`${name} is not a time as toISOString writes it`)
  }
  return at
}

export function checkSignInMessage(
  message: string,
  accountId: string,
  rules: SignInRules,
): CheckedSignIn {
  const fields = parseSignInText(message)
  if (fields.accountId !== accountId) invalid(`the second line must be the account ${accountId}`)
  if (!rules.allowedDomains.includes(fields.domain)) {
    invalid(`the domain ${fields.domain} is not allowed`)
  }
  const issuedAt = timeOf(fields.issuedAt, 'Issued At')
  const expiresAt = timeOf(fields.expiresAt, 'Expiration Time')
  if (expiresAt <= issuedAt || expiresAt - issuedAt > MAX_SPAN_MS) {
    expired('Expiration Time must be after Issued At and at most 10 minutes later')
  }
  if (rules.now >= expiresAt) expired('the text has expired')
  if (issuedAt - rules.now > CLOCK_SKEW_MS) expired('the text is issued in the future')
  return { domain: fields.domain, nonce: fields.nonce, expiresAt }
}
