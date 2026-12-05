import { randomBytes } from 'node:crypto'
import postgres, { type Sql } from 'postgres'
import { inject } from 'vitest'
import { connect, migrate } from '../../src/database.ts'
import { createKeyCipher, type KeyCipher } from '../../src/key-cipher.ts'
import { type PgStore, pgStore } from '../../src/pg-store.ts'

export type TestDatabase = {
  url: string
  role: string
  open(): Sql
  drop(): Promise<void>
}

export async function freshDatabase(): Promise<TestDatabase> {
  const admin = inject('adminDatabaseUrl')
  const suffix = randomBytes(6).toString('hex')
  const name = `probono_${suffix}`
  const role = `web_runner_${suffix}`
  const password = randomBytes(12).toString('hex')
  const root = postgres(admin, { max: 1, onnotice: () => undefined })
  await root.unsafe(`create database ${name}`)
  await root.unsafe(
    `create role ${role} login password '${password}' nosuperuser nocreatedb nocreaterole noinherit`,
  )
  await root.unsafe(`alter role ${role} set search_path = web_runner`)
  const adminUrl = new URL(admin)
  adminUrl.pathname = `/${name}`
  const inside = postgres(adminUrl.toString(), { max: 1, onnotice: () => undefined })
  await inside.unsafe('revoke create on schema public from public')
  await inside.unsafe(`create schema if not exists web_runner authorization ${role}`)
  await inside.unsafe('revoke all on schema web_runner from public')
  await inside.end({ timeout: 1 })
  const url = new URL(admin)
  url.username = role
  url.password = password
  url.pathname = `/${name}`
  const opened: Sql[] = []
  return {
    url: url.toString(),
    role,
    open() {
      const sql = connect(url.toString())
      opened.push(sql)
      return sql
    },
    async drop() {
      await Promise.all(opened.map((sql) => sql.end({ timeout: 1 })))
      await root.unsafe(`drop database if exists ${name} with (force)`)
      await root.unsafe(`drop role if exists ${role}`)
      await root.end({ timeout: 1 })
    },
  }
}

export function testCipher(): KeyCipher {
  return createKeyCipher(randomBytes(32))
}

export async function migratedStore(
  database: TestDatabase,
  cipher: KeyCipher = testCipher(),
): Promise<{ sql: Sql; store: PgStore; cipher: KeyCipher }> {
  const sql = database.open()
  await migrate(sql)
  return { sql, store: pgStore(sql, cipher), cipher }
}
