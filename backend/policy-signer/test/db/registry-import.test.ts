import { writeFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type Database, run } from '../../src/database.ts'
import { migrate } from '../../src/migrations.ts'
import type { GrantRecord } from '../../src/registry.ts'
import { PostgresGrantRegistry } from '../../src/registry-postgres.ts'
import { tempRegistryPath } from '../support/fakes.ts'
import { closeAll, freshDatabaseUrl, opened } from './support.ts'

const grants: GrantRecord[] = [1, 2, 3].map((n) => ({
  grantId: `grant-imported-${n}`,
  accountId: `0.0.${1000 + n}`,
  labGrantKey: `${n}`.repeat(64),
  labAccountId: '0.0.600',
}))

const open: Database[] = []
let url: string
let db: Database
let registry: PostgresGrantRegistry

beforeEach(async () => {
  url = await freshDatabaseUrl()
  db = opened(url)
  open.push(db)
  await migrate(db)
  registry = new PostgresGrantRegistry(db)
})

afterEach(async () => {
  await closeAll(open.splice(0))
})

function registryFile(records: GrantRecord[]): string {
  const path = tempRegistryPath('import')
  writeFileSync(path, JSON.stringify({ version: 1, grants: records }, null, 2))
  return path
}

describe('importing the old registry file', () => {
  it('imports every grant of the file into an empty registry, in order, in one go', async () => {
    const path = registryFile(grants)
    await expect(registry.importFile(path)).resolves.toEqual({ status: 'imported', grants: 3 })
    await expect(registry.list()).resolves.toEqual(grants)
    const marks = await run(db.pool, 'SELECT source_path, grants FROM registry_imports')
    expect(marks).toEqual([{ source_path: path, grants: 3 }])
    const times = await run(db.pool, 'SELECT registered_at FROM grants')
    expect(times.every((row) => row.registered_at === null)).toBe(true)
  })

  it('imports nothing new on a rerun', async () => {
    const path = registryFile(grants)
    await registry.importFile(path)
    const again = await registry.importFile(path)
    expect(again).toMatchObject({ status: 'already_imported' })
    await expect(registry.list()).resolves.toEqual(grants)
    const marks = await run(db.pool, 'SELECT count(*)::int AS count FROM registry_imports')
    expect(marks).toEqual([{ count: 1 }])
  })

  it('imports nothing again after a restart, even once the ledger dropped the imported rows', async () => {
    const path = registryFile(grants)
    await registry.importFile(path)
    await registry.replaceFromLedger(async () => ({ grants: [] }))
    await expect(registry.list()).resolves.toEqual([])
    const restarted = opened(url)
    open.push(restarted)
    const again = new PostgresGrantRegistry(restarted)
    await expect(again.importFile(path)).resolves.toMatchObject({ status: 'already_imported' })
    await expect(again.list()).resolves.toEqual([])
  })

  it('does nothing when there is no file', async () => {
    await expect(registry.importFile(tempRegistryPath('missing'))).resolves.toEqual({
      status: 'no_file',
    })
    await expect(registry.list()).resolves.toEqual([])
  })

  it('does not import into a registry that already holds grants', async () => {
    const [first, ...rest] = grants
    if (!first) throw new Error('no grant')
    await registry.inOpeningTurn((turn) => turn.add(first))
    await expect(registry.importFile(registryFile(rest))).resolves.toEqual({
      status: 'not_empty',
    })
    await expect(registry.list()).resolves.toEqual([first])
  })

  it('writes nothing when the file is malformed or repeats a grant', async () => {
    const malformed = tempRegistryPath('malformed')
    writeFileSync(malformed, '{')
    await expect(registry.importFile(malformed)).rejects.toThrow(/not JSON/)
    const first = grants[0] as GrantRecord
    const repeated = registryFile([first, { ...first, accountId: '0.0.1999' }])
    await expect(registry.importFile(repeated)).rejects.toThrow(/duplicate key/)
    await expect(registry.list()).resolves.toEqual([])
    const marks = await run(db.pool, 'SELECT count(*)::int AS count FROM registry_imports')
    expect(marks).toEqual([{ count: 0 }])
  })

  it('starts even with a malformed file once the import is done', async () => {
    const path = registryFile(grants)
    await registry.importFile(path)
    writeFileSync(path, '{')
    await expect(registry.importFile(path)).resolves.toMatchObject({ status: 'already_imported' })
  })

  it('starts even with a malformed file when the registry already holds grants', async () => {
    const [first] = grants as [GrantRecord]
    await registry.inOpeningTurn((turn) => turn.add(first))
    const malformed = tempRegistryPath('leftover')
    writeFileSync(malformed, '{')
    await expect(registry.importFile(malformed)).resolves.toEqual({ status: 'not_empty' })
  })

  it('imports once when two signers start together', async () => {
    const path = registryFile(grants)
    const other = opened(url)
    open.push(other)
    const outcomes = await Promise.all([
      registry.importFile(path),
      new PostgresGrantRegistry(other).importFile(path),
    ])
    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual([
      'already_imported',
      'imported',
    ])
    await expect(registry.list()).resolves.toEqual(grants)
  })
})

describe('the startup rebuild after the import', () => {
  it('logs how many grants it dropped and names each imported one', async () => {
    const logs: string[] = []
    const logged = new PostgresGrantRegistry(db, { log: (line) => logs.push(line) })
    const [onLedger, offLedger] = grants as [GrantRecord, GrantRecord]
    await logged.importFile(registryFile([onLedger, offLedger]))
    await logged.replaceFromLedger(async () => ({ grants: [onLedger] }))
    expect(logs).toContain(
      `dropped imported grant ${offLedger.grantId} (account ${offLedger.accountId}): the ledger does not show it`,
    )
    expect(logs).toContain('the ledger rebuild dropped 1 grants from the registry')
  })

  it('keeps the grants the ledger has, drops imported ones it does not, keeps fresh ones', async () => {
    const [onLedger, offLedger, fresh] = grants as [GrantRecord, GrantRecord, GrantRecord]
    await registry.importFile(registryFile([onLedger, offLedger]))
    await registry.inOpeningTurn((turn) => turn.add(fresh))
    const read = { grants: [{ ...onLedger, labAccountId: '0.0.601' }], skipped: [] }
    await expect(registry.replaceFromLedger(async () => read)).resolves.toBe(read)
    await expect(registry.list()).resolves.toEqual([
      { ...onLedger, labAccountId: '0.0.601' },
      fresh,
    ])
  })

  it('drops a grant registered before the ledger read and missing from it', async () => {
    const [old] = grants as [GrantRecord]
    await registry.inOpeningTurn((turn) => turn.add(old))
    await run(db.pool, `UPDATE grants SET registered_at = now() - interval '1 hour'`)
    await registry.replaceFromLedger(async () => ({ grants: [] }))
    await expect(registry.list()).resolves.toEqual([])
  })
})
