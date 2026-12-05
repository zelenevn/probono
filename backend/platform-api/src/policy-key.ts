import { errorMessage, isRecord } from './http.ts'
import { fetchWithin } from './upstream.ts'

export type PolicyKeySourceOptions = {
  signerUrl: string
  fetch?: typeof fetch
  refreshMs?: number
  now?: () => number
  log?: (line: string) => void
}

export type PolicyKeySource = () => Promise<string | null>

type Read = { key: string; reason: null } | { key: null; reason: string }

const DEFAULT_REFRESH_MS = 60_000
const NULL_RETRY_MS = 5_000
const rawKeyHex = /^(?:[0-9a-f]{64}|[0-9a-f]{66})$/

async function readKey(url: string, fetchImpl: typeof fetch): Promise<Read> {
  let response: Response
  try {
    response = await fetchWithin(fetchImpl, url, {}, 5_000)
  } catch (error) {
    return { key: null, reason: `the signer did not answer: ${errorMessage(error)}` }
  }
  if (!response.ok) return { key: null, reason: `the signer answered HTTP ${response.status}` }
  let body: unknown
  try {
    body = await response.json()
  } catch {
    return { key: null, reason: 'the signer answered with no JSON' }
  }
  if (!isRecord(body) || typeof body.key !== 'string') {
    return { key: null, reason: 'the signer answered without a key' }
  }
  const key = body.key.toLowerCase()
  if (!rawKeyHex.test(key)) return { key: null, reason: 'the signer answered with a malformed key' }
  return { key, reason: null }
}

export function policyKeySource(options: PolicyKeySourceOptions): PolicyKeySource {
  const url = `${options.signerUrl.replace(/\/+$/, '')}/policy-key`
  const fetchImpl = options.fetch ?? fetch
  const refreshMs = options.refreshMs ?? DEFAULT_REFRESH_MS
  const now = options.now ?? Date.now
  const log = options.log ?? ((line: string) => console.error(line))
  const retryMs = Math.min(refreshMs, NULL_RETRY_MS)
  let cached: { key: string | null; readAt: number } | null = null
  let lastReason: string | null = null
  let pending: Promise<string | null> | null = null
  const note = (read: Read) => {
    if (read.reason !== null && read.reason !== lastReason) {
      log(`policy key from ${url} unavailable: ${read.reason}`)
    }
    if (read.reason === null && lastReason !== null) log(`policy key from ${url} available again`)
    lastReason = read.reason
  }
  return async () => {
    if (cached && now() - cached.readAt < (cached.key ? refreshMs : retryMs)) return cached.key
    pending ??= readKey(url, fetchImpl).then((read) => {
      note(read)
      cached = { key: read.key, readAt: now() }
      pending = null
      return read.key
    })
    return pending
  }
}
