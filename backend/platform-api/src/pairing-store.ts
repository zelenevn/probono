import { JsonFile } from './files.ts'

export type PairingRole = 'lab' | 'donor' | 'provider' | 'buyer'
export type StoredStatus = 'waiting' | 'account_created' | 'applied'

export type PairingRecord = {
  code: string
  role: PairingRole
  agentPublicKey: string
  fingerprint: string
  status: StoredStatus
  accountId: string | null
  ownerAccount: string | null
  applicationId: string | null
  createdAt: string
  expiresAt: string
  accountAt: string | null
}

type Document = { pairings: PairingRecord[] }

export const WAITING_MS = 15 * 60 * 1000
export const KEPT_MS = 30 * 24 * 60 * 60 * 1000
const EXPIRED_KEPT_MS = 24 * 60 * 60 * 1000

export function isKept(record: PairingRecord, now: number): boolean {
  if (record.accountAt !== null) return now - Date.parse(record.accountAt) < KEPT_MS
  return now - Date.parse(record.expiresAt) < EXPIRED_KEPT_MS
}

export class PairingStore {
  readonly #file: JsonFile<Document>

  constructor(path: string) {
    this.#file = new JsonFile<Document>(path, () => ({ pairings: [] }))
  }

  async get(code: string, now: number): Promise<PairingRecord | null> {
    const { pairings } = await this.#file.read()
    const record = pairings.find((candidate) => candidate.code === code)
    return record && isKept(record, now) ? record : null
  }

  add(make: (kept: PairingRecord[]) => PairingRecord, now: number): Promise<PairingRecord> {
    return this.#file.update((document) => {
      const kept = document.pairings.filter((record) => isKept(record, now))
      const record = make(kept)
      return { value: { pairings: [...kept, record] }, result: record }
    })
  }

  change(
    code: string,
    now: number,
    apply: (record: PairingRecord | null) => PairingRecord,
  ): Promise<PairingRecord> {
    return this.#file.update((document) => {
      const record = document.pairings.find(
        (candidate) => candidate.code === code && isKept(candidate, now),
      )
      const changed = apply(record ?? null)
      if (!record || changed === record) return { value: document, result: changed }
      Object.assign(record, changed)
      return { value: document, result: record }
    })
  }
}
