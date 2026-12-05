import { setTimeout as sleep } from 'node:timers/promises'
import { PrivateKey } from '@hiero-ledger/sdk'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type Database, run } from '../../src/database.ts'
import { migrate } from '../../src/migrations.ts'
import { PostgresNonceStore } from '../../src/nonces-postgres.ts'
import { type GrantOpenerDeps, grantOpener } from '../../src/open-grant.ts'
import { type GrantRecord, RegistryError } from '../../src/registry.ts'
import { PostgresGrantRegistry } from '../../src/registry-postgres.ts'
import { closeAll, freshDatabaseUrl, opened } from './support.ts'

const policy = PrivateKey.generateED25519().publicKey
const refund = PrivateKey.generateED25519().publicKey
const LAB = '0.0.600'
const NOW = 1_800_000_000
const WINDOW = 300

const open: Database[] = []
let url: string
let nextAccount: number

beforeEach(async () => {
  url = await freshDatabaseUrl()
  const first = copy()
  await migrate(first)
  nextAccount = 9_000
})

afterEach(async () => {
  await closeAll(open.splice(0))
})

function copy(): Database {
  const database = opened(url)
  open.push(database)
  return database
}

function body(labAccountId = LAB) {
  return { labGrantKey: PrivateKey.generateED25519().publicKey.toStringRaw(), labAccountId }
}

function signerCopy(overrides: Partial<GrantOpenerDeps> = {}) {
  const registry = new PostgresGrantRegistry(copy())
  const created: string[] = []
  const openGrant = grantOpener({
    registry,
    policyKey: policy,
    refundKey: refund,
    maxOpenGrants: 100,
    maxOpenGrantsPerLab: 100,
    maxGrantsPerLabPerDay: 100,
    countOpenGrants: async (records) => records.length,
    countCreatedToday: async (records) => records.length,
    createAccount: async () => {
      await sleep(20)
      nextAccount += 1
      created.push(`0.0.${nextAccount}`)
      return { accountId: `0.0.${nextAccount}`, transactionId: `0.0.700-1-${nextAccount}` }
    },
    log: () => undefined,
    ...overrides,
  })
  return { registry, openGrant, created }
}

async function attempts(
  copies: Array<ReturnType<typeof signerCopy>>,
  count: number,
  labAccountId = LAB,
) {
  const results = await Promise.allSettled(
    Array.from({ length: count }, (_, index) =>
      (copies[index % copies.length] as ReturnType<typeof signerCopy>).openGrant(
        body(labAccountId),
      ),
    ),
  )
  const refusals = results
    .filter((result) => result.status === 'rejected')
    .map((result) => (result as PromiseRejectedResult).reason.reason)
  return { opened: results.filter((result) => result.status === 'fulfilled').length, refusals }
}

describe('the per-lab open limit, with two signers', () => {
  it('lets exactly the limit through when both open for one lab at once', async () => {
    const limit = { maxOpenGrantsPerLab: 1 }
    const copies = [signerCopy(limit), signerCopy(limit)]
    const { opened: count, refusals } = await attempts(copies, 6)
    expect(count).toBe(1)
    expect(refusals).toEqual(Array(5).fill('too_many_open_grants_for_lab'))
    const created = copies.flatMap((each) => each.created)
    expect(created).toHaveLength(1)
    const stored = await copies[0]?.registry.list()
    expect(stored?.map((record) => record.accountId).sort()).toEqual(created.sort())
  })

  it('still lets another lab open', async () => {
    const limit = { maxOpenGrantsPerLab: 1 }
    const copies = [signerCopy(limit), signerCopy(limit)]
    await attempts(copies, 4)
    await expect(copies[1]?.openGrant(body('0.0.601'))).resolves.toMatchObject({
      accountId: expect.any(String),
    })
  })
})

describe('the daily limit, with two signers', () => {
  it('lets exactly the limit through when both open for one lab at once', async () => {
    const limit = {
      maxGrantsPerLabPerDay: 3,
      countOpenGrants: async () => 0,
    }
    const copies = [signerCopy(limit), signerCopy(limit)]
    const { opened: count, refusals } = await attempts(copies, 8)
    expect(count).toBe(3)
    expect(refusals).toEqual(Array(5).fill('too_many_grants_for_lab_today'))
    expect(copies.flatMap((each) => each.created)).toHaveLength(3)
  })
})

describe('a grant registered once', () => {
  const record: GrantRecord = {
    grantId: 'grant-once-01',
    accountId: '0.0.7001',
    labGrantKey: 'ab'.repeat(32),
    labAccountId: LAB,
  }

  it('accepts one of two copies registering the same grant at once', async () => {
    const registries = [new PostgresGrantRegistry(copy()), new PostgresGrantRegistry(copy())]
    const results = await Promise.allSettled(
      registries.map((registry) => registry.inOpeningTurn((turn) => turn.add(record))),
    )
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    const [refused] = results.filter((result) => result.status === 'rejected')
    expect((refused as PromiseRejectedResult).reason).toBeInstanceOf(RegistryError)
    await expect(registries[0]?.list()).resolves.toEqual([record])
  })

  it('refuses the same account under another grant ID, by the unique constraint', async () => {
    const registry = new PostgresGrantRegistry(copy())
    await registry.inOpeningTurn((turn) => turn.add(record))
    await expect(
      registry.inOpeningTurn((turn) => turn.add({ ...record, grantId: 'grant-once-02' })),
    ).rejects.toThrow(/account 0\.0\.7001 is already registered/)
    await expect(
      registry.inOpeningTurn((turn) => turn.add({ ...record, accountId: '0.0.7002' })),
    ).rejects.toThrow(/grant grant-once-01 is already registered/)
    const rows = await run(copy().pool, 'SELECT grant_id FROM grants')
    expect(rows).toEqual([{ grant_id: 'grant-once-01' }])
  })
})

describe('a nonce used once', () => {
  it('lets exactly one of many concurrent uses through, across two signers', async () => {
    const stores = [new PostgresNonceStore(copy(), WINDOW), new PostgresNonceStore(copy(), WINDOW)]
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        (stores[index % 2] as PostgresNonceStore).firstUse('nonce-raced-0123456789', NOW),
      ),
    )
    expect(results.filter(Boolean)).toHaveLength(1)
  })

  it('refuses within five minutes and accepts again after, as the memory did', async () => {
    const store = new PostgresNonceStore(copy(), WINDOW)
    await expect(store.firstUse('nonce-window-0123456789', NOW)).resolves.toBe(true)
    await expect(store.firstUse('nonce-window-0123456789', NOW + WINDOW - 1)).resolves.toBe(false)
    await expect(store.firstUse('nonce-window-0123456789', NOW + WINDOW)).resolves.toBe(true)
  })

  it('remembers a nonce across a restart', async () => {
    const before = copy()
    await expect(
      new PostgresNonceStore(before, WINDOW).firstUse('nonce-restart-0123456789', NOW),
    ).resolves.toBe(true)
    await before.close()
    open.splice(open.indexOf(before), 1)
    const after = new PostgresNonceStore(copy(), WINDOW)
    await expect(after.firstUse('nonce-restart-0123456789', NOW + 10)).resolves.toBe(false)
  })

  it('forgets nonces older than the window', async () => {
    const db = copy()
    const store = new PostgresNonceStore(db, WINDOW)
    await store.firstUse('nonce-old-0123456789abc', NOW)
    await store.firstUse('nonce-new-0123456789abc', NOW + WINDOW + 1)
    const rows = await run(db.pool, 'SELECT nonce FROM signed_open_nonces')
    expect(rows).toEqual([{ nonce: 'nonce-new-0123456789abc' }])
  })
})

describe('a database that stops answering', () => {
  it('fails a read with a DatabaseError and its ping says no', async () => {
    const db = copy()
    const registry = new PostgresGrantRegistry(db)
    await expect(db.ping()).resolves.toBe(true)
    await run(
      copy().pool,
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid()`,
    )
    await db.close()
    await expect(registry.list()).rejects.toMatchObject({ name: 'DatabaseError' })
    await expect(db.ping()).resolves.toBe(false)
  })
})
