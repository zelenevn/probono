import pg from 'pg'
import { errorMessage } from './errors.ts'

export class DatabaseError extends Error {
  override name = 'DatabaseError'
}

export type Database = {
  pool: pg.Pool
  ping: () => Promise<boolean>
  close: () => Promise<void>
}

export type Row = Record<string, unknown>

export type Queryable = Pick<pg.Pool | pg.PoolClient, 'query'>

const CONNECT_TIMEOUT_MS = 5_000
export const STATEMENT_TIMEOUT_MS = 15_000
export const LOCK_TIMEOUT_MS = 10_000
export const IDLE_IN_TRANSACTION_TIMEOUT_MS = 60_000
export const QUERY_TIMEOUT_MS = 20_000
const PING_TIMEOUT_MS = 5_000
const DEFAULT_PORT = '5432'
export const UNIQUE_VIOLATION = '23505'
const brokenClients = new WeakSet<pg.PoolClient>()

export function discardAfterUse(client: pg.PoolClient): void {
  brokenClients.add(client)
}

export function describeDatabaseUrl(url: string): string {
  try {
    const parsed = new URL(url)
    return `${parsed.hostname}:${parsed.port || DEFAULT_PORT}${parsed.pathname}`
  } catch {
    return 'an unreadable URL'
  }
}

export function sqlState(error: unknown): string | undefined {
  const cause = error instanceof DatabaseError ? error.cause : error
  if (typeof cause !== 'object' || cause === null || !('code' in cause)) return undefined
  return typeof cause.code === 'string' ? cause.code : undefined
}

export async function run<T extends Row = Row>(
  on: Queryable,
  text: string,
  values: unknown[] = [],
): Promise<T[]> {
  try {
    const result = await on.query<T>(text, values)
    return result.rows
  } catch (error) {
    throw new DatabaseError(`database query failed: ${errorMessage(error)}`, { cause: error })
  }
}

export async function withClient<T>(
  database: Database,
  task: (client: pg.PoolClient) => Promise<T>,
  log: (line: string) => void = (line) => console.error(line),
): Promise<T> {
  let client: pg.PoolClient
  try {
    client = await database.pool.connect()
  } catch (error) {
    throw new DatabaseError(`database connection failed: ${errorMessage(error)}`, { cause: error })
  }
  const onError = (error: Error) => log(`database connection failed: ${errorMessage(error)}`)
  client.on('error', onError)
  let broken = false
  try {
    return await task(client)
  } catch (error) {
    if (error instanceof DatabaseError) broken = true
    throw error
  } finally {
    client.off('error', onError)
    client.release(broken || brokenClients.has(client))
  }
}

function timeout(ms: number): Promise<false> {
  return new Promise((resolve) => setTimeout(() => resolve(false), ms).unref())
}

export function openDatabase(
  url: string,
  log: (line: string) => void = (line) => console.error(line),
): Database {
  const pool = new pg.Pool({
    connectionString: url,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    statement_timeout: STATEMENT_TIMEOUT_MS,
    lock_timeout: LOCK_TIMEOUT_MS,
    idle_in_transaction_session_timeout: IDLE_IN_TRANSACTION_TIMEOUT_MS,
    query_timeout: QUERY_TIMEOUT_MS,
    keepAlive: true,
  })
  pool.on('error', (error) => log(`idle database connection failed: ${errorMessage(error)}`))
  const ping = async (): Promise<boolean> => {
    const answered = pool.query('SELECT 1').then(
      () => true,
      () => false,
    )
    return Promise.race([answered, timeout(PING_TIMEOUT_MS)])
  }
  return { pool, ping, close: () => pool.end() }
}

export async function connectDatabase(
  url: string,
  log: (line: string) => void = (line) => console.error(line),
): Promise<Database> {
  const database = openDatabase(url, log)
  try {
    await database.pool.query('SELECT 1')
  } catch (error) {
    await database.close().catch(() => undefined)
    throw new DatabaseError(
      `cannot reach the database named by POLICY_SIGNER_DB_URL (${describeDatabaseUrl(url)}): ${errorMessage(error)}`,
      { cause: error },
    )
  }
  return database
}
