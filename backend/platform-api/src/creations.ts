import { config } from '@probono/shared'
import { isRecord } from './http.ts'
import { fetchWithin, UpstreamError } from './upstream.ts'

export type Creation = { payer: string | null; transactionId: string | null }

export type CreationReader = (accountId: string) => Promise<Creation | null>

export type CreationOptions = { mirrorNodeUrl?: string; fetch?: typeof fetch }

const timestampPattern = /^[0-9]+\.[0-9]{1,9}$/
const payerPattern = /^(0\.0\.[0-9]+)-[0-9]+-[0-9]+$/

async function readJson(
  fetchImpl: typeof fetch,
  url: string,
  what: string,
): Promise<{ status: number; body: unknown }> {
  let response: Response
  try {
    response = await fetchWithin(fetchImpl, url, { headers: { accept: 'application/json' } })
  } catch (error) {
    throw new UpstreamError('mirror_unavailable', `the Mirror Node did not answer for ${what}`, {
      cause: error,
    })
  }
  if (response.status === 404) return { status: 404, body: null }
  if (!response.ok) {
    throw new UpstreamError(
      'mirror_unavailable',
      `the Mirror Node answered HTTP ${response.status} for ${what}`,
    )
  }
  try {
    return { status: response.status, body: await response.json() }
  } catch (error) {
    throw new UpstreamError('mirror_unavailable', `the Mirror Node answered ${what} with no JSON`, {
      cause: error,
    })
  }
}

export function mirrorCreations(options: CreationOptions = {}): CreationReader {
  const base = (options.mirrorNodeUrl ?? config.mirrorNodeUrl).replace(/\/+$/, '')
  const fetchImpl = options.fetch ?? fetch
  return async (accountId) => {
    const account = await readJson(fetchImpl, `${base}/api/v1/accounts/${accountId}`, accountId)
    if (account.status === 404) return null
    if (!isRecord(account.body)) {
      throw new UpstreamError('mirror_unavailable', 'the Mirror Node answered with no account')
    }
    if (account.body.deleted === true) return null
    const created = account.body.created_timestamp
    if (typeof created !== 'string' || !timestampPattern.test(created)) {
      throw new UpstreamError(
        'mirror_unavailable',
        `the Mirror Node gives account ${accountId} no creation time`,
      )
    }
    const found = await readJson(
      fetchImpl,
      `${base}/api/v1/transactions?timestamp=${created}`,
      `the transaction at ${created}`,
    )
    const transactions =
      isRecord(found.body) && Array.isArray(found.body.transactions) ? found.body.transactions : []
    const creation = transactions.find(
      (entry) =>
        isRecord(entry) &&
        entry.name === 'CRYPTOCREATEACCOUNT' &&
        entry.entity_id === accountId &&
        entry.result === 'SUCCESS',
    )
    if (!isRecord(creation) || typeof creation.transaction_id !== 'string') {
      return { payer: null, transactionId: null }
    }
    const payer = payerPattern.exec(creation.transaction_id)?.[1] ?? null
    return { payer, transactionId: creation.transaction_id }
  }
}
