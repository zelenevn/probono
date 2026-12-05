import { randomBytes } from 'node:crypto'
import postgres, { type Sql } from 'postgres'
import { inject } from 'vitest'
import { connect } from '../../src/database.ts'

export type TestDatabase = { url: string; sql: Sql; drop: () => Promise<void> }

export async function freshDatabase(): Promise<TestDatabase> {
  const adminUrl = inject('adminDatabaseUrl')
  const admin = postgres(adminUrl, { max: 1, onnotice: () => undefined })
  const name = `t_${randomBytes(8).toString('hex')}`
  await admin.unsafe(`create database ${name} template probono`)
  const url = new URL(adminUrl)
  url.username = 'platform_api'
  url.password = inject('platformApiPassword')
  url.pathname = `/${name}`
  const sql = connect(url.toString())
  return {
    url: url.toString(),
    sql,
    drop: async () => {
      await sql.end({ timeout: 5 })
      await admin.unsafe(`drop database ${name} with (force)`)
      await admin.end({ timeout: 5 })
    },
  }
}
