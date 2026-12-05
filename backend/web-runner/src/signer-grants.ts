import { entityIdPattern } from '@probono/shared'
import { errorMessage, HttpError, isRecord } from './errors.ts'

export const SIGNER_READ_TIMEOUT_MS = 20_000
const PAGE_SIZE = 50
const MAX_PAGES = 200

export type SignerGrants = {
  list(): Promise<{ grantId: string; account: string }[]>
  labAccountOf(grantId: string): Promise<string | null>
}

export type SignerGrantsOptions = { url: string; fetch?: typeof fetch }

function unreachable(detail: string): HttpError {
  return new HttpError(502, 'signer_unreachable', detail)
}

export function signerGrantReader(options: SignerGrantsOptions): SignerGrants {
  const fetchImpl = options.fetch ?? fetch

  async function get(path: string): Promise<{ status: number; body: unknown }> {
    const url = new URL(path, options.url)
    try {
      const response = await fetchImpl(url, {
        headers: { accept: 'application/json' },
        redirect: 'manual',
        signal: AbortSignal.timeout(SIGNER_READ_TIMEOUT_MS),
      })
      return { status: response.status, body: await response.json().catch(() => null) }
    } catch (error) {
      throw unreachable(`GET ${url.pathname} at the signer failed: ${errorMessage(error)}`)
    }
  }

  return {
    async list() {
      const grants: { grantId: string; account: string }[] = []
      let after: string | null = null
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const query: string = after ? `&after=${encodeURIComponent(after)}` : ''
        const { status, body } = await get(`/grants?limit=${PAGE_SIZE}${query}`)
        const entries = isRecord(body) ? body.grants : undefined
        if (status !== 200 || !Array.isArray(entries)) {
          throw unreachable(`the signer answered GET /grants with HTTP ${status}`)
        }
        for (const entry of entries) {
          if (
            isRecord(entry) &&
            typeof entry.grantId === 'string' &&
            typeof entry.account === 'string' &&
            entityIdPattern.test(entry.account)
          ) {
            grants.push({ grantId: entry.grantId, account: entry.account })
          }
        }
        const next = isRecord(body) ? body.next : null
        if (typeof next !== 'string') return grants
        after = next
      }
      return grants
    },
    async labAccountOf(grantId) {
      const { status, body } = await get(`/grants/${encodeURIComponent(grantId)}`)
      if (status === 404) return null
      if (status !== 200 || !isRecord(body)) {
        throw unreachable(`the signer answered GET /grants/${grantId} with HTTP ${status}`)
      }
      const lab = body.labAccountId
      return typeof lab === 'string' && entityIdPattern.test(lab) ? lab : null
    },
  }
}
