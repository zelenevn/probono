import { config } from '@probono/shared'
import { isRecord } from './http.ts'
import { isReadableMirrorKey } from './signatures.ts'
import { fetchWithin, UpstreamError } from './upstream.ts'

export type MirrorAccount = { key: unknown }

export type AccountReader = (accountId: string) => Promise<MirrorAccount | null>

export type MirrorOptions = { mirrorNodeUrl?: string; fetch?: typeof fetch }

export function mirrorAccounts(options: MirrorOptions = {}): AccountReader {
  const base = (options.mirrorNodeUrl ?? config.mirrorNodeUrl).replace(/\/+$/, '')
  const fetchImpl = options.fetch ?? fetch
  return async (accountId) => {
    let response: Response
    try {
      response = await fetchWithin(fetchImpl, `${base}/api/v1/accounts/${accountId}`, {
        headers: { accept: 'application/json' },
      })
    } catch (error) {
      throw new UpstreamError(
        'mirror_unavailable',
        `the Mirror Node did not answer for ${accountId}`,
        {
          cause: error,
        },
      )
    }
    if (response.status === 404) return null
    if (!response.ok) {
      throw new UpstreamError(
        'mirror_unavailable',
        `the Mirror Node answered HTTP ${response.status} for ${accountId}`,
      )
    }
    let body: unknown
    try {
      body = await response.json()
    } catch (error) {
      throw new UpstreamError('mirror_unavailable', 'the Mirror Node answered with no JSON', {
        cause: error,
      })
    }
    if (!isRecord(body)) {
      throw new UpstreamError('mirror_unavailable', 'the Mirror Node answered with no account')
    }
    if (body.deleted === true) return null
    if (!isReadableMirrorKey(body.key)) {
      throw new UpstreamError(
        'mirror_unavailable',
        `the Mirror Node gave account ${accountId} a key that cannot be read`,
      )
    }
    return { key: body.key }
  }
}
