import { readdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import postgres, { type Sql } from 'postgres'
import { errorMessage } from './errors.ts'
import { DATABASE_URL_ENV } from './settings.ts'

export const MIGRATIONS_DIR = resolve(import.meta.dirname, '..', 'migrations')
const MIGRATION_LOCK = 7_270_301
export const STATEMENT_TIMEOUT_MS = 15_000
export const LOCK_TIMEOUT_MS = 5_000
export const IDLE_IN_TRANSACTION_TIMEOUT_MS = 30_000
export const KEEP_ALIVE_SECONDS = 30
const migrationFile = /^(\d{4})_[a-z0-9_]+\.sql$/

export function connect(url: string): Sql {
  return postgres(url, {
    max: 10,
    connect_timeout: 5,
    idle_timeout: 60,
    keep_alive: KEEP_ALIVE_SECONDS,
    connection: {
      statement_timeout: STATEMENT_TIMEOUT_MS,
      lock_timeout: LOCK_TIMEOUT_MS,
      idle_in_transaction_session_timeout: IDLE_IN_TRANSACTION_TIMEOUT_MS,
    },
    onnotice: () => undefined,
  })
}

export function describeDatabase(url: string): string {
  const parsed = new URL(url)
  return `${parsed.hostname}:${parsed.port || '5432'}${parsed.pathname}`
}

export async function migrate(sql: Sql, dir = MIGRATIONS_DIR): Promise<string[]> {
  const files = (await readdir(dir)).filter((file) => migrationFile.test(file)).sort()
  return sql.begin(async (tx) => {
    await tx`set local lock_timeout = '120s'`
    await tx`set local statement_timeout = '120s'`
    await tx`select pg_advisory_xact_lock(${MIGRATION_LOCK}::bigint)`
    await tx`
      create table if not exists schema_migrations (
        version integer primary key,
        name text not null,
        applied_at timestamptz not null default now()
      )`
    const rows = await tx<{ version: number }[]>`select version from schema_migrations`
    const applied = new Set(rows.map((row) => row.version))
    const ran: string[] = []
    for (const file of files) {
      const version = Number(migrationFile.exec(file)?.[1])
      if (applied.has(version)) continue
      await tx.unsafe(await readFile(join(dir, file), 'utf8')).simple()
      await tx`insert into schema_migrations (version, name) values (${version}, ${file})`
      ran.push(file)
    }
    return ran
  })
}

export async function openDatabase(url: string, log: (line: string) => void): Promise<Sql> {
  const sql = connect(url)
  try {
    await sql`select 1`
  } catch (error) {
    await sql.end({ timeout: 1 })
    throw new Error(
      `cannot reach the database ${describeDatabase(url)} (${DATABASE_URL_ENV}): ${errorMessage(error)}`,
    )
  }
  try {
    const ran = await migrate(sql)
    log(ran.length > 0 ? `database migrated: ${ran.join(', ')}` : 'database schema is current')
  } catch (error) {
    await sql.end({ timeout: 1 })
    throw new Error(
      `cannot migrate the database ${describeDatabase(url)} (${DATABASE_URL_ENV}): ${errorMessage(error)}`,
    )
  }
  return sql
}
