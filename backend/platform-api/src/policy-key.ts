import { isRecord } from './http.ts'
import { fetchWithin } from './upstream.ts'

export type PolicyKeySourceOptions = {
  signerUrl: string
  fetch?: typeof fetch
  refreshMs?: number
  now?: () => number
}

export type PolicyKeySource = () => Promise<string | null>

const DEFAULT_REFRESH_MS = 60_000
const NULL_RETRY_MS = 5_000
const rawKeyHex = /^(?:[0-9a-f]{64}|[0-9a-f]{66})$/

async function readKey(url: string, fetchImpl: typeof fetch): Promise<string | null> {
  try {
    const response = await fetchWithin(fetchImpl, url, {}, 5_000)
    if (!response.ok) return null
    const body: unknown = await response.json()
    if (!isRecord(body) || typeof body.key !== 'string') return null
    const key = body.key.toLowerCase()
    return rawKeyHex.test(key) ? key : null
  } catch {
    return null
  }
}

export function policyKeySource(options: PolicyKeySourceOptions): PolicyKeySource {
  const url = `${options.signerUrl.replace(/\/+$/, '')}/policy-key`
  const fetchImpl = options.fetch ?? fetch
  const refreshMs = options.refreshMs ?? DEFAULT_REFRESH_MS
  const now = options.now ?? Date.now
  const retryMs = Math.min(refreshMs, NULL_RETRY_MS)
  let cached: { key: string | null; readAt: number } | null = null
  let pending: Promise<string | null> | null = null
  return async () => {
    if (cached && now() - cached.readAt < (cached.key ? refreshMs : retryMs)) return cached.key
    pending ??= readKey(url, fetchImpl).then((key) => {
      cached = { key, readAt: now() }
      pending = null
      return key
    })
    return pending
  }
}
