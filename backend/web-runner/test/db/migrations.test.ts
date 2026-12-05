import { afterEach, describe, expect, it } from 'vitest'
import { migrate, openDatabase } from '../../src/database.ts'
import { freshDatabase, type TestDatabase } from './support.ts'

let database: TestDatabase | undefined

afterEach(async () => {
  await database?.drop()
  database = undefined
})

const tables = [
  'call_admissions',
  'calls',
  'grant_keys',
  'grants',
  'pending_grants',
  'schema_migrations',
  'used_nonces',
]

describe('migrations', () => {
  it('builds the schema from an empty database and changes nothing when run again', async () => {
    database = await freshDatabase()
    const sql = database.open()
    expect(await migrate(sql)).toEqual(['0001_initial.sql', '0002_call_starts.sql'])
    const listed = await sql<{ name: string }[]>`
      select table_name as name from information_schema.tables
      where table_schema = 'web_runner' order by table_name`
    expect(listed.map((row) => row.name)).toEqual(tables)
    const columns = async () =>
      sql`select table_name, column_name, data_type from information_schema.columns
          where table_schema = 'web_runner' order by table_name, column_name`
    const before = await columns()
    expect(await migrate(sql)).toEqual([])
    expect(await columns()).toEqual(before)
    const versions = await sql`select version, name from schema_migrations`
    expect(versions.map((row) => [row.version, row.name])).toEqual([
      [1, '0001_initial.sql'],
      [2, '0002_call_starts.sql'],
    ])
  })

  it('applies each migration once when two copies of the service start together', async () => {
    database = await freshDatabase()
    const [first, second] = [database.open(), database.open()]
    const ran = await Promise.all([migrate(first), migrate(second)])
    expect(ran.flat()).toEqual(['0001_initial.sql', '0002_call_starts.sql'])
    expect(await first`select count(*)::int as count from schema_migrations`).toEqual([
      { count: 2 },
    ])
  })

  it('opens a database, migrating it, and logs what it did', async () => {
    database = await freshDatabase()
    const lines: string[] = []
    const sql = await openDatabase(database.url, (line) => lines.push(line))
    await sql.end({ timeout: 1 })
    const again = await openDatabase(database.url, (line) => lines.push(line))
    await again.end({ timeout: 1 })
    expect(lines).toEqual([
      'database migrated: 0001_initial.sql, 0002_call_starts.sql',
      'database schema is current',
    ])
  })

  it('refuses to start with a clear error, naming the setting and not the password, when the database is unreachable', async () => {
    const url = 'postgres://web_runner:hunter2-secret@127.0.0.1:1/web_runner'
    const failure = await openDatabase(url, () => undefined).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(Error)
    const message = (failure as Error).message
    expect(message).toContain('WEB_RUNNER_DB_URL')
    expect(message).toContain('127.0.0.1:1/web_runner')
    expect(message).not.toContain('hunter2-secret')
  })

  it('runs as a login that owns only its schema, and puts every table there', async () => {
    database = await freshDatabase()
    const sql = database.open()
    await migrate(sql)
    const [me] = await sql`
      select current_user as name, current_schema() as schema,
        (select rolsuper from pg_roles where rolname = current_user) as superuser,
        has_schema_privilege('public', 'CREATE') as public_create,
        has_schema_privilege('public', 'USAGE') as public_usage`
    expect(me).toEqual({
      name: database.role,
      schema: 'web_runner',
      superuser: false,
      public_create: false,
      public_usage: false,
    })
    const placed = await sql<{ schema: string; name: string }[]>`
      select table_schema as schema, table_name as name from information_schema.tables
      where table_schema not in ('pg_catalog', 'information_schema') order by table_name`
    expect(placed.map((row) => `${row.schema}.${row.name}`)).toEqual(
      tables.map((table) => `web_runner.${table}`),
    )
  })
})
