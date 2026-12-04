import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ToolsError } from './errors.ts'
import type { Given } from './mandate.ts'

export const DONATIONS_PATH_ENV = 'PROBONO_DONATIONS_PATH'

export type DonationStatus = 'pending' | 'confirmed' | 'failed'

export type Donation = {
  grantId: string
  transactionId: string
  amount: bigint
  status: DonationStatus
  at: string
}

type StoredDonation = Omit<Donation, 'amount'> & { amount: string }

const statuses: DonationStatus[] = ['pending', 'confirmed', 'failed']
const amountText = /^(0|[1-9][0-9]{0,18})$/

export function defaultDonationsPath(env: Record<string, string | undefined> = process.env) {
  const fromEnv = env[DONATIONS_PATH_ENV]
  if (fromEnv) return resolve(fromEnv)
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '.donations', 'donations.json')
}

function unreadable(path: string, detail: string): never {
  throw new ToolsError('config_invalid', `the donation record ${path} ${detail}`)
}

function parseDonation(path: string, value: unknown): Donation {
  if (typeof value !== 'object' || value === null) unreadable(path, 'holds a malformed entry')
  const { grantId, transactionId, amount, status, at } = value as Record<string, unknown>
  if (
    typeof grantId !== 'string' ||
    typeof transactionId !== 'string' ||
    typeof amount !== 'string' ||
    !amountText.test(amount) ||
    !statuses.includes(status as DonationStatus) ||
    typeof at !== 'string'
  ) {
    unreadable(path, 'holds a malformed entry')
  }
  return { grantId, transactionId, amount: BigInt(amount), status: status as DonationStatus, at }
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
  const stored: StoredDonation[] = donations.map((entry) => ({
    ...entry,
    amount: entry.amount.toString(),
  }))
  await mkdir(dirname(path), { recursive: true })
  const partial = `${path}.partial`
  await writeFile(partial, `${JSON.stringify({ version: 1, donations: stored }, null, 2)}\n`)
  await rename(partial, path)
}

export async function recordDonation(
  path: string,
  donation: Omit<Donation, 'status' | 'at'>,
): Promise<void> {
  const donations = await readDonations(path)
  donations.push({ ...donation, status: 'pending', at: new Date().toISOString() })
  await writeDonations(path, donations)
}

export async function markDonation(
  path: string,
  transactionId: string,
  status: DonationStatus,
): Promise<void> {
  const donations = await readDonations(path)
  const entry = donations.find((donation) => donation.transactionId === transactionId)
  if (!entry) unreadable(path, `has no entry for ${transactionId}`)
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
