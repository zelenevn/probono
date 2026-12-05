import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { type Database, discardAfterUse, run, withClient } from './database.ts'
import { errorMessage } from './errors.ts'

export type Migration = { version: number; name: string; sql: string }

export class MigrationError extends Error {
  override name = 'MigrationError'
}

const defaultDirectory = resolve(import.meta.dirname, '..', 'migrations')
const migrationName = /^([0-9]{3})_[a-z0-9_]+\.sql$/
const MIGRATION_LOCK = "hashtext('policy-signer:migrations')"

function padded(version: number): string {
  return String(version).padStart(3, '0')
}

export function readMigrations(directory: string = defaultDirectory): Migration[] {
  const migrations = readdirSync(directory)
    .filter((name) => name.endsWith('.sql'))
    .map((name) => {
      const match = migrationName.exec(name)
      if (!match) throw new MigrationError(`migration ${name} is not named like 001_name.sql`)
      return { version: Number(match[1]), name, sql: readFileSync(join(directory, name), 'utf8') }
    })
    .sort((left, right) => left.version - right.version)
  migrations.forEach((migration, index) => {
    const expected = index + 1
    if (migration.version < expected) {
      throw new MigrationError(`two migrations have version ${padded(migration.version)}`)
    }
    if (migration.version > expected) {
      throw new MigrationError(`migration ${padded(expected)} is missing`)
    }
  })
  return migrations
}

export async function migrate(
  database: Database,
  migrations: readonly Migration[] = readMigrations(),
): Promise<number[]> {
  return withClient(database, async (client) => {
    await run(client, `SELECT pg_advisory_lock(${MIGRATION_LOCK})`)
    try {
      await run(
        client,
        `CREATE TABLE IF NOT EXISTS schema_migrations (
          version integer PRIMARY KEY,
          name text NOT NULL,
          applied_at timestamptz NOT NULL DEFAULT now()
        )`,
      )
      const rows = await run<{ version: number }>(client, 'SELECT version FROM schema_migrations')
      const done = new Set(rows.map((row) => row.version))
      const applied: number[] = []
      for (const migration of migrations) {
        if (done.has(migration.version)) continue
        await run(client, 'BEGIN')
        try {
          await run(client, migration.sql)
          await run(client, 'INSERT INTO schema_migrations (version, name) VALUES ($1, $2)', [
            migration.version,
            migration.name,
          ])
          await run(client, 'COMMIT')
        } catch (error) {
          await run(client, 'ROLLBACK').catch(() => discardAfterUse(client))
          throw new MigrationError(`migration ${migration.name} failed: ${errorMessage(error)}`, {
            cause: error,
          })
        }
        applied.push(migration.version)
      }
      return applied
    } finally {
      await run(client, `SELECT pg_advisory_unlock(${MIGRATION_LOCK})`).catch(() =>
        discardAfterUse(client),
      )
    }
  })
}
