import { randomBytes } from 'node:crypto'
import pg from 'pg'
import { inject } from 'vitest'
import { type Database, openDatabase } from '../../src/database.ts'

async function asAdmin(url: URL, statements: string[]): Promise<void> {
  const client = new pg.Client({ connectionString: url.toString() })
  await client.connect()
  try {
    for (const statement of statements) await client.query(statement)
  } finally {
    await client.end()
  }
}

export async function freshDatabaseUrl(): Promise<string> {
  const admin = new URL(inject('postgresUrl'))
  const name = `probono_${randomBytes(6).toString('hex')}`
  await asAdmin(admin, [`CREATE DATABASE ${name}`])
  admin.pathname = `/${name}`
  await asAdmin(admin, [
    `REVOKE ALL ON DATABASE ${name} FROM PUBLIC`,
    `GRANT CONNECT ON DATABASE ${name} TO policy_signer`,
    'REVOKE ALL ON SCHEMA public FROM PUBLIC',
    'CREATE SCHEMA policy_signer AUTHORIZATION policy_signer',
  ])
  const signer = new URL(admin)
  signer.username = 'policy_signer'
  signer.password = inject('signerPassword')
  return signer.toString()
}

export function opened(url: string, logs: string[] = []): Database {
  return openDatabase(url, (line) => logs.push(line))
}

export async function closeAll(databases: Database[]): Promise<void> {
  await Promise.all(databases.map((database) => database.close().catch(() => undefined)))
}
