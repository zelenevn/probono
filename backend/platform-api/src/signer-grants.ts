import { entityIdPattern } from '@probono/shared'
import { isRecord } from './http.ts'
import type { GrantReader } from './uploads.ts'
import { fetchWithin, UpstreamError } from './upstream.ts'

export type SignerGrantsOptions = { signerUrl: string; fetch?: typeof fetch }

export function signerGrants(options: SignerGrantsOptions): GrantReader {
  const base = options.signerUrl.replace(/\/+$/, '')
  const fetchImpl = options.fetch ?? fetch
  return async (grantId) => {
    let response: Response
    try {
      response = await fetchWithin(fetchImpl, `${base}/grants/${grantId}`, {
        headers: { accept: 'application/json' },
      })
    } catch (error) {
      throw new UpstreamError('signer_unavailable', 'the policy signer did not answer', {
        cause: error,
      })
    }
    if (response.status === 404) return null
    const body: unknown = response.ok ? await response.json().catch(() => null) : null
    if (!isRecord(body) || typeof body.labAccountId !== 'string') {
      throw new UpstreamError(
        'signer_unavailable',
        `the policy signer answered HTTP ${response.status} without the grant's lab account`,
      )
    }
    if (!entityIdPattern.test(body.labAccountId)) {
      throw new UpstreamError(
        'signer_unavailable',
        'the policy signer gave a malformed lab account',
      )
    }
    return { labAccountId: body.labAccountId }
  }
}
