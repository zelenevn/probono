import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { PrecheckStatusError } from '@hiero-ledger/sdk'
import { getJson, mirrorUrl, stateDir } from './stack.ts'

export type JournalEntry = {
  transactionId: string
  purpose: string
  from: string
  to: string
  usdcUnits: string
  tinybar: string
  status: 'pending' | 'done' | 'failed'
  result?: string
  at: string
}

export async function readJournal(path: string): Promise<JournalEntry[]> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as JournalEntry[]
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

export async function writeJournal(path: string, entries: readonly JournalEntry[]): Promise<void> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 })
  await writeFile(path, `${JSON.stringify(entries, null, 2)}\n`, { mode: 0o600 })
}

export async function ledgerResult(transactionId: string): Promise<string | null> {
  const response = await fetch(`${mirrorUrl}/api/v1/transactions/${transactionId}`, {
    signal: AbortSignal.timeout(15_000),
  })
  if (response.status === 404) return null
  if (!response.ok)
    throw new Error(`the Mirror Node answered ${response.status} for ${transactionId}`)
  const answer = (await response.json()) as { transactions?: { result?: string; nonce?: number }[] }
  return answer.transactions?.find((entry) => (entry.nonce ?? 0) === 0)?.result ?? null
}

export const PENDING_LAPSE_MS = 180_000

export async function settlePending(path: string): Promise<JournalEntry[]> {
  const entries = await readJournal(path)
  let changed = false
  for (const entry of entries) {
    if (entry.status !== 'pending') continue
    const result = await ledgerResult(entry.transactionId)
    if (result === null && Date.now() - Date.parse(entry.at) > PENDING_LAPSE_MS) {
      entry.status = 'failed'
      entry.result = `not on the Mirror Node ${PENDING_LAPSE_MS / 1000} s after it was sent`
      changed = true
      continue
    }
    if (result === null) {
      throw new Error(
        `${entry.transactionId} in ${path} is still pending and the Mirror Node does not show it; run again in a minute`,
      )
    }
    entry.status = result === 'SUCCESS' ? 'done' : 'failed'
    entry.result = result
    changed = true
  }
  if (changed) await writeJournal(path, entries)
  return entries
}

export function usdcSent(entries: readonly JournalEntry[]): bigint {
  return entries
    .filter((entry) => entry.status !== 'failed')
    .reduce((sum, entry) => sum + BigInt(entry.usdcUnits), 0n)
}

export async function recorded<T>(
  path: string,
  entry: Omit<JournalEntry, 'status' | 'at'>,
  send: () => Promise<T>,
): Promise<{ value: T; result: string }> {
  const entries = await readJournal(path)
  const pending: JournalEntry = { ...entry, status: 'pending', at: new Date().toISOString() }
  entries.push(pending)
  await writeJournal(path, entries)
  let value: T
  try {
    value = await send()
  } catch (error) {
    if (!(error instanceof PrecheckStatusError)) throw error
    pending.status = 'failed'
    pending.result = error.status.toString()
    await writeJournal(path, entries)
    throw new Error(`${entry.transactionId} was refused before consensus with ${pending.result}`, {
      cause: error,
    })
  }
  const result = await waitForResult(entry.transactionId)
  pending.status = result === 'SUCCESS' ? 'done' : 'failed'
  pending.result = result
  await writeJournal(path, entries)
  return { value, result }
}

export async function waitForResult(transactionId: string, timeoutMs = 90_000): Promise<string> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const result = await ledgerResult(transactionId).catch(() => null)
    if (result !== null) return result
    if (Date.now() > deadline)
      throw new Error(`${transactionId} is not on the Mirror Node after ${timeoutMs / 1000} s`)
    await new Promise((done) => setTimeout(done, 2_000))
  }
}

export type MirrorRecord = {
  transaction_id: string
  consensus_timestamp: string
  result: string
  nonce: number
  scheduled: boolean
  charged_tx_fee: number
  transfers?: { account: string; amount: number }[]
  token_transfers?: { token_id: string; account: string; amount: number }[]
}

export async function mirrorRecords(transactionId: string): Promise<MirrorRecord[]> {
  const answer = await getJson<{ transactions?: MirrorRecord[] }>(
    `${mirrorUrl}/api/v1/transactions/${transactionId}`,
  )
  return (answer.transactions ?? []).filter((entry) => !entry.scheduled)
}
