import { MirrorNodeError, type TopicMessage } from '@probono/shared'
import { describe, expect, it } from 'vitest'
import {
  cachedListing,
  DEFAULT_PAGE_SIZE,
  GrantListQueryError,
  type GrantPage,
  LIST_CACHE_MS,
  listGrants,
  MAX_PAGE_SIZE,
  type PageQuery,
  parsePageQuery,
} from './grant-list.ts'
import type { GrantLedger } from './grant-state.ts'
import type { GrantRecord } from './registry.ts'

function record(index: number): GrantRecord {
  return {
    grantId: `grant-${index.toString(16).padStart(16, '0')}`,
    accountId: `0.0.${9000 + index}`,
    labGrantKey: 'aa'.repeat(32),
    labAccountId: '0.0.4004',
  }
}

const records = [1, 2, 3, 4, 5].map(record)
const feed: TopicMessage[] = []

function ledger(state: GrantLedger['state'], spendingAllowed: boolean): GrantLedger {
  return { state, spendingAllowed } as GrantLedger
}

const healthy = {
  records: () => records,
  readFeed: async () => feed,
  ledgerOf: async (grant: GrantRecord) =>
    grant.grantId === records[1]?.grantId ? ledger('active', true) : ledger('open', false),
}

describe('parsePageQuery', () => {
  it('defaults to the first page of the default size', () => {
    expect(parsePageQuery(new URLSearchParams())).toEqual({
      limit: DEFAULT_PAGE_SIZE,
      after: null,
    })
  })

  it('reads a limit and a cursor', () => {
    const query = parsePageQuery(new URLSearchParams(`limit=2&after=${records[0]?.grantId}`))
    expect(query).toEqual({ limit: 2, after: records[0]?.grantId })
  })

  it.each([
    ['a limit of zero', 'limit=0'],
    ['a limit above the maximum', `limit=${MAX_PAGE_SIZE + 1}`],
    ['a limit that is not a whole number', 'limit=2.5'],
    ['a limit that is not a number', 'limit=all'],
    ['a cursor that is not a grant ID', 'after=..%2Fregistry'],
  ])('refuses %s', (_, text) => {
    expect(() => parsePageQuery(new URLSearchParams(text))).toThrow(GrantListQueryError)
  })
})

describe('listGrants', () => {
  it('lists each grant with its account, state and whether spending is allowed', async () => {
    const page = await listGrants({ limit: 2, after: null }, healthy)
    expect(page).toEqual({
      grants: [
        {
          grantId: records[0]?.grantId,
          account: '0.0.9001',
          state: 'open',
          spendingAllowed: false,
        },
        {
          grantId: records[1]?.grantId,
          account: '0.0.9002',
          state: 'active',
          spendingAllowed: true,
        },
      ],
      next: records[1]?.grantId,
    })
  })

  it('pages on from the cursor and ends with no next page', async () => {
    const second = await listGrants({ limit: 2, after: records[1]?.grantId ?? null }, healthy)
    expect(second.grants.map((grant) => grant.grantId)).toEqual([
      records[2]?.grantId,
      records[3]?.grantId,
    ])
    const last = await listGrants({ limit: 2, after: second.next }, healthy)
    expect(last).toMatchObject({ grants: [{ grantId: records[4]?.grantId }], next: null })
  })

  it('gives no next page when the page ends exactly at the last grant', async () => {
    const page = await listGrants({ limit: 5, after: null }, healthy)
    expect(page.grants).toHaveLength(5)
    expect(page.next).toBeNull()
  })

  it('refuses a cursor that names no grant in the registry', async () => {
    const run = listGrants({ limit: 2, after: 'grant-ffffffffffffffff' }, healthy)
    await expect(run).rejects.toBeInstanceOf(GrantListQueryError)
  })

  it('marks a grant whose ledger cannot be read and still lists the others', async () => {
    const page = await listGrants(
      { limit: 3, after: null },
      {
        ...healthy,
        ledgerOf: async (grant) => {
          if (grant.grantId === records[1]?.grantId) throw new MirrorNodeError('HTTP 503')
          return ledger('open', true)
        },
      },
    )
    expect(page.grants).toEqual([
      { grantId: records[0]?.grantId, account: '0.0.9001', state: 'open', spendingAllowed: true },
      { grantId: records[1]?.grantId, account: '0.0.9002', error: 'mirror_unavailable' },
      { grantId: records[2]?.grantId, account: '0.0.9003', state: 'open', spendingAllowed: true },
    ])
  })

  it('marks every grant of the page when the request feed cannot be read', async () => {
    const readFeed = async (): Promise<TopicMessage[]> => {
      throw new MirrorNodeError('timed out')
    }
    const page = await listGrants({ limit: 2, after: null }, { ...healthy, readFeed })
    expect(page.grants).toEqual([
      { grantId: records[0]?.grantId, account: '0.0.9001', error: 'mirror_unavailable' },
      { grantId: records[1]?.grantId, account: '0.0.9002', error: 'mirror_unavailable' },
    ])
    expect(page.next).toBe(records[1]?.grantId)
  })

  it('lets a failure that is not the Mirror Node fail the list', async () => {
    const ledgerOf = async (): Promise<GrantLedger> => {
      throw new TypeError('a bug')
    }
    const run = listGrants({ limit: 2, after: null }, { ...healthy, ledgerOf })
    await expect(run).rejects.toBeInstanceOf(TypeError)
  })
})

describe('cachedListing', () => {
  const page: GrantPage = { grants: [], next: null }

  function counting() {
    const calls: PageQuery[] = []
    const list = async (query: PageQuery) => {
      calls.push(query)
      return page
    }
    return { calls, list }
  }

  it('reads a page once for repeated requests within the time to live', async () => {
    const { calls, list } = counting()
    let now = 1_000
    const cached = cachedListing(list, LIST_CACHE_MS, () => now)
    await cached({ limit: 20, after: null })
    now += LIST_CACHE_MS - 1
    await expect(cached({ limit: 20, after: null })).resolves.toBe(page)
    expect(calls).toHaveLength(1)
  })

  it('shares one read between requests that arrive at the same time', async () => {
    const { calls, list } = counting()
    const cached = cachedListing(list, LIST_CACHE_MS, () => 1_000)
    await Promise.all([cached({ limit: 20, after: null }), cached({ limit: 20, after: null })])
    expect(calls).toHaveLength(1)
  })

  it('reads again once the time to live has passed', async () => {
    const { calls, list } = counting()
    let now = 1_000
    const cached = cachedListing(list, LIST_CACHE_MS, () => now)
    await cached({ limit: 20, after: null })
    now += LIST_CACHE_MS
    await cached({ limit: 20, after: null })
    expect(calls).toHaveLength(2)
  })

  it('keeps pages for another limit or cursor apart', async () => {
    const { calls, list } = counting()
    const cached = cachedListing(list, LIST_CACHE_MS, () => 1_000)
    await cached({ limit: 20, after: null })
    await cached({ limit: 10, after: null })
    await cached({ limit: 20, after: records[0]?.grantId ?? null })
    expect(calls).toHaveLength(3)
  })

  it('does not keep a failed read, so the next request tries again', async () => {
    let attempts = 0
    const cached = cachedListing(
      async () => {
        attempts += 1
        if (attempts === 1) throw new GrantListQueryError('no grant in the registry')
        return page
      },
      LIST_CACHE_MS,
      () => 1_000,
    )
    await expect(cached({ limit: 20, after: null })).rejects.toBeInstanceOf(GrantListQueryError)
    await expect(cached({ limit: 20, after: null })).resolves.toBe(page)
    expect(attempts).toBe(2)
  })
})
