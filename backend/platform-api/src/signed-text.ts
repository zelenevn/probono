export type SignedText = {
  domain: string
  account: string
  fields: Record<string, string>
}

export type Template = { title: string; keys: readonly string[] }

export const applicationTemplate: Template = {
  title: 'Probono application',
  keys: [
    'Role',
    'Requested name',
    'Applicant account',
    'Agent account',
    'Network',
    'Form hash',
    'Version',
    'Nonce',
    'Issued At',
    'Expiration Time',
  ],
}

export const uploadTemplate: Template = {
  title: 'Probono upload',
  keys: ['Kind', 'Grant', 'SHA-256', 'Network', 'Version', 'Nonce', 'Issued At', 'Expiration Time'],
}

export const MAX_VALIDITY_MS = 10 * 60 * 1000
export const CLOCK_SKEW_MS = 60 * 1000

const ascii = /^[\x20-\x7e\n]*$/
const domainPattern = /^[A-Za-z0-9.-]+(?::[0-9]{1,5})?$/
const isoTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const noncePattern = /^[0-9a-f]{32}$/

function firstLine(template: Template, domain: string): string {
  return `${domain} wants you to sign a ${template.title} with your Hedera account:`
}

export function buildSignedText(
  template: Template,
  domain: string,
  account: string,
  fields: Record<string, string>,
): string {
  return [
    firstLine(template, domain),
    account,
    '',
    template.title,
    '',
    ...template.keys.map((key) => `${key}: ${fields[key] ?? ''}`),
  ].join('\n')
}

export function parseSignedText(text: string, template: Template): SignedText | null {
  if (!ascii.test(text)) return null
  const lines = text.split('\n')
  if (lines.length !== 5 + template.keys.length) return null
  const suffix = ` wants you to sign a ${template.title} with your Hedera account:`
  const head = lines[0] ?? ''
  if (!head.endsWith(suffix)) return null
  const domain = head.slice(0, -suffix.length)
  const account = lines[1] ?? ''
  if (!domainPattern.test(domain) || account.length === 0) return null
  const fields: Record<string, string> = {}
  for (const [index, key] of template.keys.entries()) {
    const line = lines[5 + index] ?? ''
    const prefix = `${key}: `
    if (!line.startsWith(prefix) || line.length === prefix.length) return null
    fields[key] = line.slice(prefix.length)
  }
  return buildSignedText(template, domain, account, fields) === text
    ? { domain, account, fields }
    : null
}

export function isNonce(value: string): boolean {
  return noncePattern.test(value)
}

export function readTime(value: unknown): number | null {
  if (typeof value !== 'string' || !isoTime.test(value)) return null
  const time = Date.parse(value)
  if (Number.isNaN(time) || new Date(time).toISOString() !== value) return null
  return time
}

export function checkTimes(issuedAt: number, expiresAt: number, now: number): string | null {
  if (expiresAt <= issuedAt) return 'the expiration time is not after the issue time'
  if (expiresAt - issuedAt > MAX_VALIDITY_MS) return 'the two times are more than 10 minutes apart'
  if (now >= expiresAt) return 'the signed text has expired'
  if (issuedAt - now > CLOCK_SKEW_MS) return 'the signed text was issued in the future'
  return null
}
