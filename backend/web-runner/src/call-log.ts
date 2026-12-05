import { join } from 'node:path'
import { isRecord } from './errors.ts'
import { readJsonFile, writeJsonFile } from './json-file.ts'
import { oneAtATimePer } from './one-at-a-time.ts'

export type ReceiptState = {
  status: 'matched' | 'mismatched' | 'pending' | 'missing' | 'unreadable' | 'unchecked'
  sequenceNumber: number | null
  mismatches: string[]
  reason?: string
  detail?: string
}

export type KeptCall = {
  callId: string
  providerName: string
  model: string
  prompt: string
  answer: string | null
  amount: string
  transactionId: string
  outcome: string
  receipt: ReceiptState
  createdAt: string
  receiptFrom?: number
}

const grantIdForm = /^[a-z0-9-]{4,40}$/

function isKeptCall(value: unknown): value is KeptCall {
  return (
    isRecord(value) &&
    typeof value.callId === 'string' &&
    typeof value.prompt === 'string' &&
    typeof value.transactionId === 'string' &&
    isRecord(value.receipt)
  )
}

export class CallLog {
  readonly #dir: string
  readonly #cache = new Map<string, KeptCall[]>()
  readonly #perGrant = oneAtATimePer()

  private constructor(dir: string) {
    this.#dir = dir
  }

  static async open(dir: string): Promise<CallLog> {
    return new CallLog(dir)
  }

  #path(grantId: string): string {
    if (!grantIdForm.test(grantId)) throw new RangeError(`not a grant ID: ${grantId}`)
    return join(this.#dir, `${grantId}.json`)
  }

  async list(grantId: string): Promise<KeptCall[]> {
    const cached = this.#cache.get(grantId)
    if (cached) return [...cached]
    const path = this.#path(grantId)
    const stored = await readJsonFile(path)
    if (stored === undefined) return []
    const calls = isRecord(stored) ? stored.calls : undefined
    if (!Array.isArray(calls) || !calls.every(isKeptCall)) {
      throw new Error(`${path} cannot be read: it is not a list of calls`)
    }
    this.#cache.set(grantId, calls)
    return [...calls]
  }

  async #change(grantId: string, edit: (calls: KeptCall[]) => KeptCall[]): Promise<void> {
    await this.#perGrant(grantId, async () => {
      const calls = edit(await this.list(grantId))
      await writeJsonFile(this.#path(grantId), { calls })
      this.#cache.set(grantId, calls)
    })
  }

  append(grantId: string, call: KeptCall): Promise<void> {
    return this.#change(grantId, (calls) => [...calls, call])
  }

  replace(grantId: string, callId: string, call: KeptCall): Promise<void> {
    return this.#change(grantId, (calls) =>
      calls.map((entry) => (entry.callId === callId ? call : entry)),
    )
  }
}
