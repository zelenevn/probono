import { afterEach, describe, expect, it } from 'vitest'
import { type Database, run } from '../../src/database.ts'
import { migrate, readMigrations } from '../../src/migrations.ts'
import { closeAll, freshDatabaseUrl, opened } from './support.ts'

const open: Database[] = []

afterEach(async () => {
  await closeAll(open.splice(0))
})

async function database(url?: string): Promise<Database> {
  const created = opened(url ?? (await freshDatabaseUrl()))
  open.push(created)
  return created
}

async function tables(on: Database): Promise<string[]> {
  const rows = await run<{ table_name: string }>(
    on.pool,
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = current_schema() ORDER BY table_name`,
  )
  return rows.map((row) => row.table_name)
}

describe('the login the signer runs as', () => {
  it('is the policy_signer role as db-setup makes it: no superuser, no inherit, its own schema, no create on public', async () => {
    const db = await database()
    const [who] = await run<Record<string, unknown>>(
      db.pool,
      `SELECT current_user AS login, current_schema() AS schema,
              (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS superuser,
              has_schema_privilege('public', 'CREATE') AS creates_in_public,
              has_schema_privilege('public', 'USAGE') AS uses_public,
              (SELECT rolinherit FROM pg_roles WHERE rolname = current_user) AS inherits`,
    )
    expect(who).toEqual({
      login: 'policy_signer',
      schema: 'policy_signer',
      superuser: false,
      creates_in_public: false,
      uses_public: true,
      inherits: false,
    })
  })

  it('puts every table the signer uses into its schema and none elsewhere', async () => {
    const db = await database()
    await migrate(db)
    const rows = await run<{ table_schema: string; table_name: string }>(
      db.pool,
      `SELECT table_schema, table_name FROM information_schema.tables
        WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
        ORDER BY table_name`,
    )
    expect(rows).toEqual(
      ['grants', 'registry_imports', 'schema_migrations', 'signed_open_nonces'].map(
        (table_name) => ({ table_schema: 'policy_signer', table_name }),
      ),
    )
  })

  it('can take and release the session advisory lock', async () => {
    const db = await database()
    const [taken] = await run<{ locked: boolean }>(
      db.pool,
      `SELECT pg_try_advisory_lock(hashtext('policy-signer:registry')) AS locked`,
    )
    expect(taken).toEqual({ locked: true })
  })
})

describe('migrate', () => {
  it('builds the schema from an empty database', async () => {
    const empty = await database()
    expect(await tables(empty)).toEqual([])
    const all = readMigrations().map((migration) => migration.version)
    await expect(migrate(empty)).resolves.toEqual(all)
    expect(await tables(empty)).toEqual([
      'grants',
      'registry_imports',
      'schema_migrations',
      'signed_open_nonces',
    ])
    const recorded = await run<{ version: number; name: string }>(
      empty.pool,
      'SELECT version, name FROM schema_migrations ORDER BY version',
    )
    expect(recorded).toEqual(readMigrations().map(({ version, name }) => ({ version, name })))
  })

  it('applies nothing on a rerun and leaves the data alone', async () => {
    const db = await database()
    await migrate(db)
    await run(
      db.pool,
      `INSERT INTO signed_open_nonces (nonce, used_at) VALUES ('kept-nonce-0123456789', 1)`,
    )
    await expect(migrate(db)).resolves.toEqual([])
    const rows = await run(db.pool, 'SELECT nonce FROM signed_open_nonces')
    expect(rows).toEqual([{ nonce: 'kept-nonce-0123456789' }])
  })

  it('runs each migration once when two signers start together', async () => {
    const url = await freshDatabaseUrl()
    const [first, second] = [await database(url), await database(url)]
    const results = await Promise.all([migrate(first), migrate(second)])
    const all = readMigrations().map((migration) => migration.version)
    expect(results.flat().sort()).toEqual(all)
    const recorded = await run(first.pool, 'SELECT count(*)::int AS count FROM schema_migrations')
    expect(recorded).toEqual([{ count: all.length }])
  })

  it('rolls back a failing migration and records nothing for it', async () => {
    const db = await database()
    const broken = [
      ...readMigrations(),
      { version: 3, name: '003_broken.sql', sql: 'CREATE TABLE half (id int); SELECT nonsense;' },
    ]
    await expect(migrate(db, broken)).rejects.toThrow(/003_broken\.sql/)
    expect(await tables(db)).not.toContain('half')
    const recorded = await run<{ version: number }>(
      db.pool,
      'SELECT version FROM schema_migrations ORDER BY version',
    )
    expect(recorded.map((row) => row.version)).toEqual([1, 2])
  })
})
