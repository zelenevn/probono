import { config } from '@probono/shared'
import { errorMessage, HttpError, isRecord } from './errors.ts'

export const MIRROR_TIMEOUT_MS = 10_000

export type MirrorReadOptions = { mirrorNodeUrl?: string; fetch?: typeof fetch }

export type AccountKeyReader = (accountId: string) => Promise<unknown | null>

function unavailable(detail: string): HttpError {
  return new HttpError(502, 'mirror_unavailable', detail)
}

export function mirrorAccountKeyReader(options: MirrorReadOptions = {}): AccountKeyReader {
  const fetchImpl = options.fetch ?? fetch
  const base = options.mirrorNodeUrl ?? config.mirrorNodeUrl
  return async (accountId) => {
    const url = new URL(`/api/v1/accounts/${accountId}`, base)
    let response: Response
    let body: unknown
    try {
      response = await fetchImpl(url, {
        headers: { accept: 'application/json' },
        redirect: 'manual',
        signal: AbortSignal.timeout(MIRROR_TIMEOUT_MS),
      })
      body = await response.json().catch(() => null)
    } catch (error) {
      throw unavailable(
        `reading account ${accountId} from the Mirror Node failed: ${errorMessage(error)}`,
      )
    }
    if (response.status === 404) return null
    if (!response.ok) {
      throw unavailable(`the Mirror Node answered HTTP ${response.status} for account ${accountId}`)
    }
    if (!isRecord(body) || !('key' in body)) {
      throw unavailable(`the Mirror Node shows no key for account ${accountId}`)
    }
    return body.key
  }
}
