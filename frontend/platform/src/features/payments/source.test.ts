import { QueryClient } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ProviderDirectory } from '../../integrations/ens'
import { env } from '../../integrations/env'
import { probono } from '../../integrations/probono'
import { providersQuery } from '../providers/queries'
import { fetchPaymentsPage } from './source'

const PAYEE = '0.0.11716993'
const UNNAMED = '0.0.4242'

const directory: ProviderDirectory = {
  blockNumber: null,
  readAt: 'block',
  source: 'sample',
  providers: [
    {
      resolved: true,
      name: 'test.providers.probono.eth',
      endpoint: null,
      models: null,
      hederaAccount: PAYEE,
      status: 'active',
      statusReason: null,
      context: null,
    },
  ],
}

const meta = {
  next: null,
  receiptTopic: '0.0.11730527',
  receiptWindowSeconds: 300,
  indexedAt: '2026-12-04T21:36:33.544483406Z',
}

const indexerPayment = (payee: string, txId: string) => ({
  txId,
  consensusTimestamp: '1796419963.693114944',
  settledAt: '2026-12-04T21:32:43.693114944Z',
  payer: '0.0.11669075',
  payee,
  asset: '0.0.429274',
  amount: { value: '12500', decimals: 6, symbol: 'USDC' },
  status: 'settled',
  receipt: null,
})

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/** Answers by URL; `indexer` decides what the indexer does. The Mirror Node has no records. */
function stubFetch(indexer: (path: string) => Response | Promise<Response>) {
  const calls: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL) => {
      const url = String(input)
      calls.push(url)
      if (url.startsWith(env.indexerUrl)) return indexer(url.slice(env.indexerUrl.length))
      if (url.startsWith(probono.mirrorNodeUrl)) {
        return json(url.includes('/topics/') ? { messages: [] } : { transactions: [] })
      }
      throw new TypeError(`unexpected ${url}`)
    }),
  )
  return calls
}

function client() {
  const c = new QueryClient()
  c.setQueryData(providersQuery.queryKey, directory)
  return c
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('fetchPaymentsPage', () => {
  it('reads the indexer and names payees from ENS, keeping payments to unnamed accounts', async () => {
    const calls = stubFetch((path) =>
      path.startsWith('/payments')
        ? json({
            payments: [
              indexerPayment(PAYEE, '0.0.7162784-1796419958-161429223'),
              indexerPayment(UNNAMED, '0.0.7162784-1796419958-161429224'),
            ],
            ...meta,
          })
        : json({ receipts: [], ...meta }),
    )
    const page = await fetchPaymentsPage(client())
    expect(page.source).toEqual({ kind: 'indexer', indexedAt: meta.indexedAt })
    expect(page.payments.map((p) => [p.payee, p.state])).toEqual([
      [PAYEE, 'awaiting'],
      [UNNAMED, 'awaiting'],
    ])
    expect(page.namesByAccount[PAYEE]).toEqual([
      { name: 'test.providers.probono.eth', delisted: false },
    ])
    expect(page.namesByAccount[UNNAMED]).toBeUndefined()
    expect(page.receiptTopic).toBe('0.0.11730527')
    expect(calls.some((u) => u.startsWith(probono.mirrorNodeUrl))).toBe(false)
  })

  it.each([
    ['is unreachable', () => Promise.reject(new TypeError('Failed to fetch'))],
    [
      'answers with an error',
      () => json({ error: { message: 'down', code: 'store_unavailable' } }, 503),
    ],
    ['fails the schema check', () => json({ payments: 'none' })],
  ])('falls back to the Mirror Node when the indexer %s', async (_, indexer) => {
    const calls = stubFetch(indexer)
    const page = await fetchPaymentsPage(client())
    expect(page.source.kind).toBe('mirror')
    expect(page.receiptTopic).toBe(probono.topics.receipts.id)
    expect(page.accounts).toEqual([PAYEE])
    expect(calls.some((u) => u.includes(`/api/v1/transactions?account.id=${PAYEE}`))).toBe(true)
  })

  it('does not fall back when the caller cancels', async () => {
    stubFetch(() => Promise.reject(new DOMException('aborted', 'AbortError')))
    const controller = new AbortController()
    controller.abort()
    await expect(fetchPaymentsPage(client(), controller.signal)).rejects.toThrow()
  })
})
