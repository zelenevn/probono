import { setTimeout as sleep } from 'node:timers/promises'
import pg from 'pg'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  type Database,
  IDLE_IN_TRANSACTION_TIMEOUT_MS,
  LOCK_TIMEOUT_MS,
  run,
  STATEMENT_TIMEOUT_MS,
} from '../../src/database.ts'
import { OpeningBusyError } from '../../src/errors.ts'
import { migrate } from '../../src/migrations.ts'
import type { GrantRecord } from '../../src/registry.ts'
import { PostgresGrantRegistry, REGISTRY_LOCK } from '../../src/registry-postgres.ts'
import { closeAll, freshDatabaseUrl, opened } from './support.ts'

const record: GrantRecord = {
  grantId: 'grant-locked-01',
  accountId: '0.0.7101',
  labGrantKey: 'cd'.repeat(32),
  labAccountId: '0.0.600',
}

const open: Database[] = []
let url: string

beforeEach(async () => {
  url = await freshDatabaseUrl()
  await migrate(copy())
})

afterEach(async () => {
  await closeAll(open.splice(0))
})

function copy(): Database {
  const database = opened(url)
  open.push(database)
  return database
}

function registry(options: ConstructorParameters<typeof PostgresGrantRegistry>[1] = {}) {
  return new PostgresGrantRegistry(copy(), { log: () => undefined, ...options })
}

function gate() {
  let release: () => void = () => undefined
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

async function holderPid(on: Database): Promise<number | undefined> {
  const rows = await run<{ pid: number }>(
    on.pool,
    `SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND granted`,
  )
  return rows[0]?.pid
}

describe('the pool', () => {
  it('sets the statement, lock and idle-in-transaction timeouts on every connection', async () => {
    const db = copy()
    const milliseconds = (name: string) =>
      `(extract(epoch FROM current_setting('${name}')::interval) * 1000)::int`
    const [settings] = await run<Record<string, number>>(
      db.pool,
      `SELECT ${milliseconds('statement_timeout')} AS statement,
              ${milliseconds('lock_timeout')} AS lock,
              ${milliseconds('idle_in_transaction_session_timeout')} AS idle`,
    )
    expect(settings).toEqual({
      statement: STATEMENT_TIMEOUT_MS,
      lock: LOCK_TIMEOUT_MS,
      idle: IDLE_IN_TRANSACTION_TIMEOUT_MS,
    })
  })
})

describe('the opening lock', () => {
  it('refuses with OpeningBusyError when another session holds it past the wait', async () => {
    const holder = new pg.Client({ connectionString: url })
    await holder.connect()
    try {
      await holder.query(`SELECT pg_advisory_lock(${REGISTRY_LOCK})`)
      const started = Date.now()
      await expect(
        registry({ openingWaitMs: 300, retryMs: 50 }).inOpeningTurn(async () => 'ran'),
      ).rejects.toBeInstanceOf(OpeningBusyError)
      expect(Date.now() - started).toBeLessThan(3_000)
    } finally {
      await holder.end()
    }
  })

  it('is released for another pool when the task throws', async () => {
    await expect(
      registry().inOpeningTurn(async () => {
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    await expect(
      registry({ openingWaitMs: 500, retryMs: 50 }).inOpeningTurn(async () => 'next'),
    ).resolves.toBe('next')
  })

  it('is freed when the holding session is killed', async () => {
    const holding = gate()
    const entered = gate()
    const first = registry().inOpeningTurn(async () => {
      entered.release()
      await holding.promise
    })
    await entered.promise
    const admin = copy()
    const pid = await holderPid(admin)
    expect(pid).toBeDefined()
    await run(admin.pool, 'SELECT pg_terminate_backend($1)', [pid])
    await expect(
      registry({ openingWaitMs: 2_000, retryMs: 50 }).inOpeningTurn(async () => 'free'),
    ).resolves.toBe('free')
    holding.release()
    await first
  })
})

describe('the startup rebuild during an opening', () => {
  it('waits for the opening and keeps the grant it registered', async () => {
    const holding = gate()
    const added = gate()
    const opening = registry().inOpeningTurn(async (turn) => {
      await turn.add(record)
      added.release()
      await holding.promise
    })
    await added.promise
    const rebuilding = registry({ retryMs: 50 }).replaceFromLedger(async () => ({ grants: [] }))
    await sleep(300)
    let done = false
    void rebuilding.then(() => {
      done = true
    })
    await sleep(50)
    expect(done).toBe(false)
    holding.release()
    await opening
    await rebuilding
    await expect(registry().list()).resolves.toEqual([record])
  })
})
