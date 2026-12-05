import { existsSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import type pg from 'pg'
import {
  type Database,
  DatabaseError,
  discardAfterUse,
  type Queryable,
  run,
  sqlState,
  UNIQUE_VIOLATION,
  withClient,
} from './database.ts'
import { OpeningBusyError } from './errors.ts'
import {
  type GrantRecord,
  type GrantRegistry,
  type LedgerRead,
  loadRegistry,
  type OpeningTurn,
  RegistryError,
  validateRecord,
} from './registry.ts'

export const REGISTRY_LOCK = "hashtext('policy-signer:registry')"
export const LEDGER_CATCH_UP_SECONDS = 300
export const OPENING_LOCK_WAIT_MS = 60_000
export const MAINTENANCE_LOCK_WAIT_MS = 600_000
const LOCK_RETRY_MS = 250

type GrantRow = {
  grant_id: string
  account_id: string
  lab_grant_key: string
  lab_account_id: string
}

const selectGrants =
  'SELECT grant_id, account_id, lab_grant_key, lab_account_id FROM grants ORDER BY position'

const upsertGrant = `INSERT INTO grants (grant_id, account_id, lab_grant_key, lab_account_id, registered_at)
  VALUES ($1, $2, $3, $4, now())
  ON CONFLICT (grant_id) DO UPDATE SET
    account_id = EXCLUDED.account_id,
    lab_grant_key = EXCLUDED.lab_grant_key,
    lab_account_id = EXCLUDED.lab_account_id`

function recordOf(row: GrantRow): GrantRecord {
  return {
    grantId: row.grant_id,
    accountId: row.account_id,
    labGrantKey: row.lab_grant_key,
    labAccountId: row.lab_account_id,
  }
}

function valuesOf(record: GrantRecord): string[] {
  return [record.grantId, record.accountId, record.labGrantKey, record.labAccountId]
}

async function listOn(on: Queryable): Promise<GrantRecord[]> {
  return (await run<GrantRow>(on, selectGrants)).map(recordOf)
}

async function findOn(on: Queryable, grantId: string): Promise<GrantRecord | undefined> {
  const rows = await run<GrantRow>(
    on,
    'SELECT grant_id, account_id, lab_grant_key, lab_account_id FROM grants WHERE grant_id = $1',
    [grantId],
  )
  const [row] = rows
  return row ? recordOf(row) : undefined
}

function duplicateOf(error: unknown, record: GrantRecord): RegistryError | null {
  if (!(error instanceof DatabaseError) || sqlState(error) !== UNIQUE_VIOLATION) return null
  const cause = error.cause as { constraint?: unknown }
  if (cause.constraint === 'grants_account_id_key') {
    return new RegistryError(`account ${record.accountId} is already registered`)
  }
  return new RegistryError(`grant ${record.grantId} is already registered`)
}

async function addOn(on: Queryable, record: GrantRecord): Promise<void> {
  const valid = validateRecord(record)
  try {
    await run(
      on,
      `INSERT INTO grants (grant_id, account_id, lab_grant_key, lab_account_id, registered_at)
        VALUES ($1, $2, $3, $4, now())`,
      valuesOf(valid),
    )
  } catch (error) {
    throw duplicateOf(error, valid) ?? error
  }
}

export type ImportOutcome =
  | { status: 'no_file' }
  | { status: 'already_imported'; importedAt: Date }
  | { status: 'not_empty' }
  | { status: 'imported'; grants: number }

export type RegistryOptions = {
  openingWaitMs?: number
  maintenanceWaitMs?: number
  retryMs?: number
  log?: (line: string) => void
}

async function tryLock(client: pg.PoolClient): Promise<boolean> {
  const [row] = await run<{ locked: boolean }>(
    client,
    `SELECT pg_try_advisory_lock(${REGISTRY_LOCK}) AS locked`,
  )
  return row?.locked === true
}

async function holdingLock<T>(
  client: pg.PoolClient,
  wait: { waitMs: number; retryMs: number },
  task: () => Promise<T>,
): Promise<T> {
  const deadline = Date.now() + wait.waitMs
  while (!(await tryLock(client))) {
    if (Date.now() >= deadline) {
      throw new OpeningBusyError(
        `another grant opening has held the registry lock for ${wait.waitMs} ms`,
      )
    }
    await sleep(wait.retryMs)
  }
  try {
    return await task()
  } finally {
    await run(client, `SELECT pg_advisory_unlock(${REGISTRY_LOCK})`).catch(() =>
      discardAfterUse(client),
    )
  }
}

async function transaction<T>(client: pg.PoolClient, task: () => Promise<T>): Promise<T> {
  await run(client, 'BEGIN')
  try {
    const result = await task()
    await run(client, 'COMMIT')
    return result
  } catch (error) {
    await run(client, 'ROLLBACK').catch(() => discardAfterUse(client))
    throw error
  }
}

type DroppedRow = { grant_id: string; account_id: string; imported: boolean }

export class PostgresGrantRegistry implements GrantRegistry {
  readonly #database: Database
  readonly #openingWait: { waitMs: number; retryMs: number }
  readonly #maintenanceWait: { waitMs: number; retryMs: number }
  readonly #log: (line: string) => void

  constructor(database: Database, options: RegistryOptions = {}) {
    this.#database = database
    const retryMs = options.retryMs ?? LOCK_RETRY_MS
    this.#openingWait = { waitMs: options.openingWaitMs ?? OPENING_LOCK_WAIT_MS, retryMs }
    this.#maintenanceWait = {
      waitMs: options.maintenanceWaitMs ?? MAINTENANCE_LOCK_WAIT_MS,
      retryMs,
    }
    this.#log = options.log ?? ((line) => console.error(line))
  }

  list(): Promise<GrantRecord[]> {
    return listOn(this.#database.pool)
  }

  find(grantId: string): Promise<GrantRecord | undefined> {
    return findOn(this.#database.pool, grantId)
  }

  inOpeningTurn<T>(task: (turn: OpeningTurn) => Promise<T>): Promise<T> {
    return withClient(this.#database, (client) =>
      holdingLock(client, this.#openingWait, () =>
        task({
          list: () => listOn(client),
          find: (grantId) => findOn(client, grantId),
          add: (record) => addOn(client, record),
        }),
      ),
    )
  }

  #maintenance<T>(task: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    return withClient(this.#database, (client) =>
      holdingLock(client, this.#maintenanceWait, () => transaction(client, () => task(client))),
    )
  }

  async replaceFromLedger<R extends LedgerRead>(read: () => Promise<R>): Promise<R> {
    const [clock] = await run<{ started: Date }>(
      this.#database.pool,
      'SELECT clock_timestamp() AS started',
    )
    if (!clock) throw new DatabaseError('the database did not tell its time')
    const result = await read()
    const grants = result.grants.map(validateRecord)
    const dropped = await this.#maintenance(async (client) => {
      const rows = await run<DroppedRow>(
        client,
        `DELETE FROM grants
          WHERE NOT (grant_id = ANY($1::text[]))
            AND (registered_at IS NULL OR registered_at < $2::timestamptz - make_interval(secs => $3))
          RETURNING grant_id, account_id, registered_at IS NULL AS imported`,
        [grants.map((grant) => grant.grantId), clock.started, LEDGER_CATCH_UP_SECONDS],
      )
      for (const grant of grants) await run(client, upsertGrant, valuesOf(grant))
      return rows
    })
    for (const row of dropped.filter((each) => each.imported)) {
      this.#log(
        `dropped imported grant ${row.grant_id} (account ${row.account_id}): the ledger does not show it`,
      )
    }
    this.#log(`the ledger rebuild dropped ${dropped.length} grants from the registry`)
    return result
  }

  async mergeLedger(records: readonly GrantRecord[]): Promise<void> {
    const grants = records.map(validateRecord)
    await this.#maintenance(async (client) => {
      for (const grant of grants) await run(client, upsertGrant, valuesOf(grant))
    })
  }

  async importFile(path: string): Promise<ImportOutcome> {
    if (!existsSync(path)) return { status: 'no_file' }
    return this.#maintenance(async (client): Promise<ImportOutcome> => {
      const [earlier] = await run<{ imported_at: Date }>(
        client,
        'SELECT imported_at FROM registry_imports ORDER BY imported_at LIMIT 1',
      )
      if (earlier) return { status: 'already_imported', importedAt: earlier.imported_at }
      const [stored] = await run<{ any: boolean }>(
        client,
        'SELECT EXISTS (SELECT 1 FROM grants) AS any',
      )
      if (stored?.any) return { status: 'not_empty' }
      const records = loadRegistry(path)
      for (const record of records) {
        await run(
          client,
          `INSERT INTO grants (grant_id, account_id, lab_grant_key, lab_account_id, registered_at)
            VALUES ($1, $2, $3, $4, NULL)`,
          valuesOf(record),
        )
      }
      await run(client, 'INSERT INTO registry_imports (source_path, grants) VALUES ($1, $2)', [
        path,
        records.length,
      ])
      return { status: 'imported', grants: records.length }
    })
  }
}
