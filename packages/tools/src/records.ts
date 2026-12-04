import { mkdir, rename, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { InferenceRequest } from '@probono/shared'

export const RECORDS_DIR_ENV = 'PROBONO_RECORDS_DIR'

export type CallOutcome = 'answered' | 'paid_but_no_answer' | 'unknown'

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
}

const transactionIdForm = /^0\.0\.[1-9][0-9]*-[0-9]{1,19}-[0-9]{9}$/

export function defaultRecordsDir(): string {
  const fromEnv = process.env[RECORDS_DIR_ENV]
  if (fromEnv) return resolve(fromEnv)
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '.records')
}

export async function saveCallRecord(directory: string, record: CallRecord): Promise<string> {
  if (!transactionIdForm.test(record.transactionId)) {
    throw new RangeError(`not a Mirror Node transaction id: ${record.transactionId}`)
  }
  await mkdir(directory, { recursive: true })
  const path = join(directory, `${record.transactionId}.json`)
  const partial = `${path}.partial`
  await writeFile(partial, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
  await rename(partial, path)
  return path
}
