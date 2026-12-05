import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { readMigrations } from './migrations.ts'

function directoryWith(files: Record<string, string>): string {
  const directory = mkdtempSync(join(tmpdir(), 'signer-migrations-'))
  for (const [name, sql] of Object.entries(files)) writeFileSync(join(directory, name), sql)
  return directory
}

describe('readMigrations', () => {
  it('reads the shipped migrations in order, starting at 1 with no gap', () => {
    const migrations = readMigrations()
    expect(migrations.length).toBeGreaterThan(0)
    expect(migrations.map((migration) => migration.version)).toEqual(
      migrations.map((_migration, index) => index + 1),
    )
  })

  it('orders the files by version and keeps their SQL', () => {
    const directory = directoryWith({
      '002_second.sql': 'SELECT 2;',
      '001_first.sql': 'SELECT 1;',
    })
    expect(readMigrations(directory)).toEqual([
      { version: 1, name: '001_first.sql', sql: 'SELECT 1;' },
      { version: 2, name: '002_second.sql', sql: 'SELECT 2;' },
    ])
  })

  it.each([
    ['a gap', { '001_first.sql': '', '003_third.sql': '' }, /002/],
    ['a repeated version', { '001_first.sql': '', '001_again.sql': '' }, /001/],
    ['a file with another name', { '001_first.sql': '', 'notes.sql': '' }, /notes\.sql/],
  ])('refuses a directory with %s', (_name, files, message) => {
    expect(() => readMigrations(directoryWith(files))).toThrow(message)
  })
})
