import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { connect, migrate } from '../../src/database.ts'
import { PgStore } from '../../src/pg-store.ts'
import { application, spent } from '../support/store-contract.ts'
import { freshDatabase, type TestDatabase } from './database.ts'

let database: TestDatabase

beforeEach(async () => {
  database = await freshDatabase()
  await migrate(database.sql)
})

afterEach(async () => {
  await database.drop()
})

describe('timeouts', () => {
  it('sets the statement, lock and idle-in-transaction timeouts on every connection', async () => {
    const [row] = await database.sql<
      { statement: string; lock: string; idle: string }[]
    >`select current_setting('statement_timeout') as statement,
        current_setting('lock_timeout') as lock,
        current_setting('idle_in_transaction_session_timeout') as idle`
    expect(row).toEqual({ statement: '10s', lock: '5s', idle: '15s' })
  })

  it('fails an application in bounded time while another session holds the lock, and frees it', async () => {
    const holder = connect(database.url)
    const store = new PgStore(database.sql)
    let release = () => {}
    const released = new Promise<void>((done) => {
      release = done
    })
    const holding = holder.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(7270102::bigint)`
      await released
    })
    try {
      await new Promise((done) => setTimeout(done, 200))
      const started = Date.now()
      const error = await store.add(application(), spent()).then(
        () => null,
        (caught: unknown) => caught,
      )
      const took = Date.now() - started
      expect(error).toMatchObject({ code: '55P03' })
      expect(took).toBeGreaterThanOrEqual(4_500)
      expect(took).toBeLessThan(8_000)
    } finally {
      release()
      await holding
      await holder.end({ timeout: 5 })
    }
    expect(await store.add(application(), spent())).toBeTruthy()
  })

  it('cuts off a stalled statement in bounded time', async () => {
    const started = Date.now()
    const error = await database.sql`select pg_sleep(30)`.then(
      () => null,
      (caught: unknown) => caught,
    )
    expect(error).toMatchObject({ code: '57014' })
    expect(Date.now() - started).toBeLessThan(13_000)
  })
})

describe('the health check', () => {
  it('says why the database does not answer, without its URL or password', async () => {
    const store = new PgStore(database.sql)
    await store.check()
    await database.sql.end({ timeout: 5 })
    const error = await store.check().then(
      () => null,
      (caught: unknown) => caught as Error,
    )
    expect(error).toBeInstanceOf(Error)
    expect(error?.message).not.toContain(database.url)
    expect(error?.message).not.toContain(':test@')
  })
})
