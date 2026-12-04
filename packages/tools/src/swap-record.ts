import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type LockOptions, withDonationsLock } from './donations.ts'
import { ToolsError } from './errors.ts'
import { amountPattern, isOneOf, isRecord } from './patterns.ts'

export const SWAPS_PATH_ENV = 'PROBONO_SWAPS_PATH'

export type SwapStatus = 'pending' | 'confirmed' | 'failed'

export type NewSwap = {
  decisionId: string
  transactionId: string
  hbarIn: bigint
  minOut: bigint
  lapsesAt: number
}

type Kept = NewSwap & { published: boolean; at: string }

export type ConfirmedSwap = Kept & { status: 'confirmed'; usdcOut: bigint }

export type UnsettledSwap = Kept & { status: 'pending' | 'failed'; usdcOut: null }

export type SwapEntry = ConfirmedSwap | UnsettledSwap

export type Settlement = { status: 'confirmed'; usdcOut: bigint } | { status: 'failed' }

const unsettled = ['pending', 'failed'] as const

export function defaultSwapsPath(env: Record<string, string | undefined> = process.env): string {
  const fromEnv = env[SWAPS_PATH_ENV]
  if (fromEnv) return resolve(fromEnv)
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '.swaps', 'swaps.json')
}

function unreadable(path: string, detail: string): never {
  throw new ToolsError('config_invalid', `the swap record ${path} ${detail}`)
}

function unwritable(path: string, detail: string, cause?: unknown): never {
  throw new ToolsError('record_failed', `the swap record ${path} ${detail}`, { cause })
}

function amountOf(value: unknown): bigint | undefined {
  return typeof value === 'string' && amountPattern.test(value) ? BigInt(value) : undefined
}

function settlementOf(path: string, status: unknown, usdcOut: unknown) {
  if (status === 'confirmed') {
    const amount = amountOf(usdcOut)
    if (amount === undefined)
      unreadable(path, 'holds a confirmed swap without the USDC it received')
    return { status, usdcOut: amount } as const
  }
  if (!isOneOf(unsettled, status)) unreadable(path, 'holds a swap with an unknown status')
  if (usdcOut !== null) unreadable(path, `holds a ${status} swap with a USDC amount`)
  return { status, usdcOut: null } as const
}

function parseEntry(path: string, value: unknown): SwapEntry {
  if (!isRecord(value)) unreadable(path, 'holds a malformed entry')
  const hbarIn = amountOf(value.hbarIn)
  const minOut = amountOf(value.minOut)
  const { decisionId, transactionId, lapsesAt, published, at } = value
  if (
    typeof decisionId !== 'string' ||
    typeof transactionId !== 'string' ||
    hbarIn === undefined ||
    minOut === undefined ||
    typeof lapsesAt !== 'number' ||
    !Number.isSafeInteger(lapsesAt) ||
    typeof published !== 'boolean' ||
    typeof at !== 'string'
  ) {
    unreadable(path, 'holds a malformed entry')
  }
  const kept = { decisionId, transactionId, hbarIn, minOut, lapsesAt, published, at }
  return { ...kept, ...settlementOf(path, value.status, value.usdcOut) }
}

export async function readSwaps(path: string): Promise<SwapEntry[]> {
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
  if (!isRecord(document) || document.version !== 1 || !Array.isArray(document.swaps)) {
    return unreadable(path, 'is not a version 1 record')
  }
  return document.swaps.map((entry) => parseEntry(path, entry))
}

async function writeSwaps(path: string, swaps: SwapEntry[]): Promise<void> {
  const stored = swaps.map((entry) => ({
    ...entry,
    hbarIn: entry.hbarIn.toString(),
    minOut: entry.minOut.toString(),
    usdcOut: entry.usdcOut === null ? null : entry.usdcOut.toString(),
  }))
  const partial = `${path}.${randomBytes(6).toString('hex')}.partial`
  try {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(partial, `${JSON.stringify({ version: 1, swaps: stored }, null, 2)}\n`)
    await rename(partial, path)
  } catch (error) {
    unwritable(path, 'cannot be written', error)
  }
}

export async function recordSwap(path: string, swap: NewSwap): Promise<void> {
  const swaps = await readSwaps(path)
  const taken = swaps.some(
    (entry) => entry.transactionId === swap.transactionId || entry.decisionId === swap.decisionId,
  )
  if (taken) unwritable(path, `already holds ${swap.decisionId}`)
  swaps.push({
    ...swap,
    status: 'pending',
    usdcOut: null,
    published: false,
    at: new Date().toISOString(),
  })
  await writeSwaps(path, swaps)
}

async function update(
  path: string,
  transactionId: string,
  change: (entry: SwapEntry) => SwapEntry,
): Promise<SwapEntry> {
  const swaps = await readSwaps(path)
  const index = swaps.findIndex((swap) => swap.transactionId === transactionId)
  const entry = swaps[index]
  if (!entry) unwritable(path, `has no entry for ${transactionId}`)
  const changed = change(entry)
  swaps[index] = changed
  await writeSwaps(path, swaps)
  return changed
}

export function settleSwap(
  path: string,
  transactionId: string,
  outcome: Settlement,
): Promise<SwapEntry> {
  return update(path, transactionId, (entry) => {
    if (entry.status !== 'pending') {
      unwritable(path, `holds ${transactionId} as ${entry.status}; only a pending swap can change`)
    }
    if (outcome.status === 'confirmed') return { ...entry, ...outcome }
    return { ...entry, status: 'failed', usdcOut: null }
  })
}

export function markPublished(path: string, transactionId: string): Promise<SwapEntry> {
  return update(path, transactionId, (entry) => ({ ...entry, published: true }))
}

export async function withSwapsLock<T>(
  path: string,
  run: () => Promise<T>,
  options: LockOptions = {},
): Promise<T> {
  try {
    return await withDonationsLock(path, run, options)
  } catch (error) {
    if (error instanceof ToolsError && error.reason === 'donations_locked') {
      throw new ToolsError('swaps_locked', error.detail, { cause: error })
    }
    throw error
  }
}
