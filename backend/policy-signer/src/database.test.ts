import { describe, expect, it } from 'vitest'
import { connectDatabase, DatabaseError, describeDatabaseUrl, openDatabase } from './database.ts'
import { PostgresGrantRegistry } from './registry-postgres.ts'

describe('describeDatabaseUrl', () => {
  it('names the host, port and database and never the user or password', () => {
    const described = describeDatabaseUrl('postgres://signer:db-secret@db.internal:5433/signer')
    expect(described).toBe('db.internal:5433/signer')
  })

  it('takes the default port when the URL names none', () => {
    expect(describeDatabaseUrl('postgresql://signer:db-secret@db.internal/signer')).toBe(
      'db.internal:5432/signer',
    )
  })

  it('says nothing of a value that is not a URL', () => {
    expect(describeDatabaseUrl('db-secret')).toBe('an unreadable URL')
  })
})

describe('DatabaseError', () => {
  it('keeps its cause', () => {
    const cause = new Error('ECONNREFUSED')
    expect(new DatabaseError('down', { cause }).cause).toBe(cause)
    expect(new DatabaseError('down').name).toBe('DatabaseError')
  })
})

describe('a database that cannot be reached', () => {
  const unreachable = 'postgres://signer:db-secret@127.0.0.1:1/signer'

  it('refuses to start with the setting and the address named, and no password', async () => {
    const failure = connectDatabase(unreachable, () => undefined)
    await expect(failure).rejects.toBeInstanceOf(DatabaseError)
    await expect(failure).rejects.toThrow(/POLICY_SIGNER_DB_URL \(127\.0\.0\.1:1\/signer\)/)
    await expect(failure).rejects.not.toThrow(/db-secret/)
  })

  it('answers no to a ping and fails a query with a DatabaseError', async () => {
    const database = openDatabase(unreachable, () => undefined)
    try {
      await expect(database.ping()).resolves.toBe(false)
      await expect(new PostgresGrantRegistry(database).list()).rejects.toBeInstanceOf(DatabaseError)
    } finally {
      await database.close()
    }
  })
})
