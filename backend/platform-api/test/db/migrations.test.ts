import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { migrate, openDatabase } from '../../src/database.ts'
import { application, nonce } from '../support/store-contract.ts'
import { freshDatabase, type TestDatabase } from './database.ts'

let database: TestDatabase

beforeEach(async () => {
  database = await freshDatabase()
})

afterEach(async () => {
  await database.drop()
})

async function tables(schema = 'platform_api'): Promise<string[]> {
  const rows = await database.sql<{ name: string }[]>`
    select table_name as name from information_schema.tables
    where table_schema = ${schema} order by table_name`
  return rows.map((row) => row.name)
}

function insertApplication(record: ReturnType<typeof application>) {
  return database.sql`
    insert into applications (id, role, status, ens_name, label, agent_account, owner_account,
      owner_key_on_agent_account, form, submitted_at, signed_with)
    values (${record.id}, ${record.role}, ${record.status}, ${record.ensName}, ${record.label},
      ${record.agentAccount}, ${record.ownerAccount}, false, '{}'::json, now(), 'wallet')`
}

describe('migrations', () => {
  it('creates the schema on an empty database and applies nothing on a rerun', async () => {
    expect(await tables()).toEqual([])
    expect(await migrate(database.sql)).toEqual(['0001_initial.sql'])
    expect(await tables()).toEqual(['applications', 'schema_migrations', 'spent_nonces', 'uploads'])
    expect(await tables('public')).toEqual([])
    expect(await migrate(database.sql)).toEqual([])
    const versions = await database.sql<
      { version: number }[]
    >`select version from schema_migrations`
    expect(versions.map((row) => row.version)).toEqual([1])
  })

  it('applies each migration once when two services start at the same time', async () => {
    const runs = await Promise.all([migrate(database.sql), migrate(database.sql)])
    expect(runs.flat()).toEqual(['0001_initial.sql'])
  })

  it('opens a database by its URL, migrating it', async () => {
    const lines: string[] = []
    const sql = await openDatabase(database.url, (line) => lines.push(line))
    try {
      expect(lines).toEqual(['database migrated: 0001_initial.sql'])
      expect(await tables()).toContain('applications')
    } finally {
      await sql.end({ timeout: 5 })
    }
  })
})

describe('the platform_api login', () => {
  it('works in its own schema only, as db-setup prepared it', async () => {
    const [row] = await database.sql<{ user: string; path: string }[]>`
      select current_user as user, current_setting('search_path') as path`
    expect(row).toEqual({ user: 'platform_api', path: 'platform_api' })
    await expect(database.sql`create table public.stray (id int)`).rejects.toMatchObject({
      code: '42501',
    })
  })
})

describe('the schema itself', () => {
  beforeEach(async () => {
    await migrate(database.sql)
  })

  it('refuses a second open application for a name, but not after a rejection', async () => {
    const first = application()
    await insertApplication(first)
    const twin = application({ ensName: first.ensName })
    await expect(insertApplication(twin)).rejects.toMatchObject({
      code: '23505',
      constraint_name: 'applications_open_name',
    })
    await database.sql`update applications set status = 'rejected' where id = ${first.id}`
    await insertApplication(twin)
  })

  it('refuses an unknown status, a reused nonce and an upload over 1 MB', async () => {
    await expect(insertApplication(application({ status: 'lost' as never }))).rejects.toMatchObject(
      {
        code: '23514',
      },
    )
    const used = nonce()
    await database.sql`insert into spent_nonces (nonce, keep_until) values (${used}, now())`
    await expect(
      database.sql`insert into spent_nonces (nonce, keep_until) values (${used}, now())`,
    ).rejects.toMatchObject({ code: '23505' })
    await expect(
      database.sql`insert into uploads (kind, grant_id, bytes)
        values ('spec', 'grant-1', ${Buffer.alloc(1024 * 1024 + 1)})`,
    ).rejects.toMatchObject({ code: '23514' })
  })

  it('keeps the hash and size of an upload next to its bytes', async () => {
    await database.sql`insert into uploads (kind, grant_id, bytes)
      values ('report', 'grant-1', ${Buffer.from('abc')})`
    const [row] = await database.sql<{ sha256: string; size: number }[]>`
      select sha256, size from uploads where kind = 'report' and grant_id = 'grant-1'`
    expect(row).toEqual({
      sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
      size: 3,
    })
  })
})

describe('opening a database', () => {
  it('says which database cannot be reached, without its password', async () => {
    const error = await openDatabase(
      'postgres://someone:secret-password@127.0.0.1:1/nowhere',
      () => undefined,
    ).then(
      () => new Error('opened'),
      (caught: unknown) => caught as Error,
    )
    expect(error).toBeInstanceOf(Error)
    expect(error.message).toMatch(
      /^cannot reach the database 127\.0\.0\.1:1\/nowhere \(PLATFORM_DB_URL\): /,
    )
    expect(error.message).not.toContain('secret-password')
  })
})
