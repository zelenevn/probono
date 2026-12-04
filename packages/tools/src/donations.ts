import { randomBytes } from 'node:crypto'
import { mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { entityIdPattern } from '@probono/shared'
import { ToolsError } from './errors.ts'
import type { Given } from './mandate.ts'

export const DONATIONS_PATH_ENV = 'PROBONO_DONATIONS_PATH'
export const LOCK_ATTEMPTS = 20
export const LOCK_WAIT_MS = 100

export type DonationStatus = 'pending' | 'confirmed' | 'failed'

export type Donation = {
  grantId: string
  account: string
  transactionId: string
  amount: bigint
  lapsesAt: number
  status: DonationStatus
  at: string
}

export type NewDonation = Omit<Donation, 'status' | 'at'>

type LockOptions = { attempts?: number; sleep?: (ms: number) => Promise<void> }

const statuses: DonationStatus[] = ['pending', 'confirmed', 'failed']
const amountText = /^(0|[1-9][0-9]{0,18})$/

const defaultSleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))

export function defaultDonationsPath(env: Record<string, string | undefined> = process.env) {
  const fromEnv = env[DONATIONS_PATH_ENV]
  if (fromEnv) return resolve(fromEnv)
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '.donations', 'donations.json')
}

function unreadable(path: string, detail: string): never {
  throw new ToolsError('config_invalid', `the donation record ${path} ${detail}`)
}

function unwritable(path: string, detail: string, cause?: unknown): never {
  throw new ToolsError('record_failed', `the donation record ${path} ${detail}`, { cause })
}

function isWholeSeconds(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function parseDonation(path: string, value: unknown): Donation {
  if (typeof value !== 'object' || value === null) unreadable(path, 'holds a malformed entry')
  const { grantId, account, transactionId, amount, lapsesAt, status, at } = value as Record<
    string,
    unknown
  >
  if (
    typeof grantId !== 'string' ||
    typeof account !== 'string' ||
    !entityIdPattern.test(account) ||
    typeof transactionId !== 'string' ||
    typeof amount !== 'string' ||
    !amountText.test(amount) ||
    !isWholeSeconds(lapsesAt) ||
    !statuses.includes(status as DonationStatus) ||
    typeof at !== 'string'
  ) {
    unreadable(path, 'holds a malformed entry')
  }
  return {
    grantId,
    account,
    transactionId,
    amount: BigInt(amount),
    lapsesAt,
    status: status as DonationStatus,
    at,
  }
}

export async function readDonations(path: string): Promise<Donation[]> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    return unreadable(path, 'cannot be read')
  }
  let document: unknown
  try {
    document = JSON.parse(text)
  } catch {
    return unreadable(path, 'is not JSON')
  }
  const record = document as { version?: unknown; donations?: unknown } | null
  if (record?.version !== 1 || !Array.isArray(record.donations)) {
    return unreadable(path, 'is not a version 1 record')
  }
  return record.donations.map((entry) => parseDonation(path, entry))
}

async function writeDonations(path: string, donations: Donation[]): Promise<void> {
  const stored = donations.map((entry) => ({ ...entry, amount: entry.amount.toString() }))
  const partial = `${path}.${randomBytes(6).toString('hex')}.partial`
  try {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(partial, `${JSON.stringify({ version: 1, donations: stored }, null, 2)}\n`)
    await rename(partial, path)
  } catch (error) {
    unwritable(path, 'cannot be written', error)
  }
}

export async function recordDonation(path: string, donation: NewDonation): Promise<void> {
  const donations = await readDonations(path)
  if (donations.some((entry) => entry.transactionId === donation.transactionId)) {
    unwritable(path, `already holds ${donation.transactionId}`)
  }
  donations.push({ ...donation, status: 'pending', at: new Date().toISOString() })
  await writeDonations(path, donations)
}

export async function markDonation(
  path: string,
  transactionId: string,
  status: Exclude<DonationStatus, 'pending'>,
): Promise<void> {
  const donations = await readDonations(path)
  const entry = donations.find((donation) => donation.transactionId === transactionId)
  if (!entry) unwritable(path, `has no entry for ${transactionId}`)
  if (entry.status !== 'pending') {
    unwritable(path, `holds ${transactionId} as ${entry.status}; only a pending gift can change`)
  }
  entry.status = status
  await writeDonations(path, donations)
}

export function givenSoFar(donations: Donation[], grantId: string): Given {
  const counted = donations.filter((donation) => donation.status !== 'failed')
  const sum = (entries: Donation[]) => entries.reduce((total, entry) => total + entry.amount, 0n)
  return {
    total: sum(counted),
    toGrant: sum(counted.filter((donation) => donation.grantId === grantId)),
  }
}

async function acquire(lockPath: string, options: LockOptions): Promise<void> {
  const attempts = options.attempts ?? LOCK_ATTEMPTS
  const sleep = options.sleep ?? defaultSleep
  for (let attempt = 1; ; attempt += 1) {
    try {
      const handle = await open(lockPath, 'wx', 0o600)
      await handle.writeFile(`${process.pid}\n`)
      await handle.close()
      return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        unwritable(lockPath, 'lock cannot be created', error)
      }
      if (attempt >= attempts) {
        throw new ToolsError(
          'donations_locked',
          `another run holds ${lockPath}; if no run is active, the lock is stale and can be removed`,
        )
      }
    }
    await sleep(LOCK_WAIT_MS)
  }
}

export async function withDonationsLock<T>(
  path: string,
  run: () => Promise<T>,
  options: LockOptions = {},
): Promise<T> {
  const lockPath = `${path}.lock`
  try {
    await mkdir(dirname(path), { recursive: true })
  } catch (error) {
    unwritable(path, 'directory cannot be created', error)
  }
  await acquire(lockPath, options)
  try {
    return await run()
  } finally {
    await unlink(lockPath).catch(() => undefined)
  }
}
