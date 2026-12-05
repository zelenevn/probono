export type SignedText = {
  domain: string
  account: string
  title: string
  fields: Record<string, string>
}

export const MAX_VALIDITY_MS = 10 * 60 * 1000
export const CLOCK_SKEW_MS = 60 * 1000

const ascii = /^[\x20-\x7e\n]*$/
const firstLine = /^(\S+) wants you to sign .+ with your Hedera account:$/
const isoTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/

export function parseSignedText(text: string): SignedText | null {
  if (!ascii.test(text)) return null
  const lines = text.split('\n')
  const domain = firstLine.exec(lines[0] ?? '')?.[1]
  const account = lines[1] ?? ''
  const title = lines[3] ?? ''
  if (!domain || !account || lines[2] !== '' || !title || lines[4] !== '') return null
  const fields: Record<string, string> = {}
  for (const line of lines.slice(5)) {
    const at = line.indexOf(': ')
    if (at <= 0) return null
    const key = line.slice(0, at)
    if (Object.hasOwn(fields, key)) return null
    fields[key] = line.slice(at + 2)
  }
  return { domain, account, title, fields }
}

export function readTime(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value * 1000 : null
  }
  if (typeof value !== 'string' || !isoTime.test(value)) return null
  const time = Date.parse(value)
  return Number.isNaN(time) ? null : time
}

export function checkTimes(issuedAt: number, expiresAt: number, now: number): string | null {
  if (expiresAt <= issuedAt) return 'the expiration time is not after the issue time'
  if (expiresAt - issuedAt > MAX_VALIDITY_MS) return 'the two times are more than 10 minutes apart'
  if (now >= expiresAt) return 'the signed text has expired'
  if (issuedAt - now > CLOCK_SKEW_MS) return 'the signed text was issued in the future'
  return null
}
