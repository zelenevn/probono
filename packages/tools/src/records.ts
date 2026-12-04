import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { InferenceRequest } from '@probono/shared'

export const RECORDS_DIR_ENV = 'PROBONO_RECORDS_DIR'

export type CallOutcome = 'answered' | 'paid_but_no_answer' | 'unknown'

export type ReceiptStatus = 'matched' | 'mismatched' | 'missing'

export type ReceiptCheck = {
  status: ReceiptStatus
  checkedAt: string
  sequenceNumber: number | null
  mismatches: string[]
}

export type CallRecord = {
  transactionId: string
  outcome: CallOutcome
  endpoint: string
  request: InferenceRequest
  answer: string | null
  reqHash: string
  resHash: string | null
  amount: string
  asset: string
  payTo: string
  providerReason: string | null
  mirrorError: string | null
  paidAt: string
  receipt?: ReceiptCheck
}

const transactionIdForm = /^0\.0\.[1-9][0-9]*-[0-9]{1,19}-[0-9]{9}$/

export function defaultRecordsDir(): string {
  const fromEnv = process.env[RECORDS_DIR_ENV]
  if (fromEnv) return resolve(fromEnv)
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '.records')
}

function recordPath(directory: string, transactionId: string): string {
  if (!transactionIdForm.test(transactionId)) {
    throw new RangeError(`not a Mirror Node transaction id: ${transactionId}`)
  }
  return join(directory, `${transactionId}.json`)
}

export async function loadCallRecord(
  directory: string,
  transactionId: string,
): Promise<CallRecord | null> {
  let text: string
  try {
    text = await readFile(recordPath(directory, transactionId), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  return JSON.parse(text) as CallRecord
}

export async function saveCallRecord(directory: string, record: CallRecord): Promise<string> {
  const path = recordPath(directory, record.transactionId)
  await mkdir(directory, { recursive: true })
  const partial = `${path}.partial`
  await writeFile(partial, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
  await rename(partial, path)
  return path
}
