import {
  ALL_PER_HOUR,
  type ApplicationRecord,
  type ApplicationStore,
  type Decision,
  decided,
  HOUR_MS,
  nameTaken,
  PER_ACCOUNT_PER_HOUR,
  tooManyApplications,
  unknownApplication,
} from './application-store.ts'
import { type NonceBook, nonceReused, type SpentNonce } from './nonces.ts'
import { type Kind, MAX_UPLOAD_BYTES, type UploadStore } from './upload-store.ts'

export class MemoryNonceBook implements NonceBook {
  readonly #kept = new Map<string, number>()

  async seen(nonce: string): Promise<boolean> {
    return this.#kept.has(nonce)
  }

  refuseSpent(nonce: string): void {
    if (this.#kept.has(nonce)) throw nonceReused()
  }

  keep({ nonce, keepUntil, now }: SpentNonce): void {
    for (const [entry, until] of this.#kept) if (until <= now) this.#kept.delete(entry)
    this.#kept.set(nonce, keepUntil)
  }
}

export class MemoryApplicationStore implements ApplicationStore {
  readonly #nonces: MemoryNonceBook
  readonly #records: ApplicationRecord[]

  constructor(nonces: MemoryNonceBook, records: ApplicationRecord[] = []) {
    this.#nonces = nonces
    this.#records = structuredClone(records)
  }

  async all(): Promise<ApplicationRecord[]> {
    return structuredClone(this.#records)
  }

  async ownedBy(account: string): Promise<ApplicationRecord[]> {
    return structuredClone(this.#records.filter((record) => record.ownerAccount === account))
  }

  async get(id: string): Promise<ApplicationRecord | null> {
    const record = this.#records.find((candidate) => candidate.id === id)
    return record ? structuredClone(record) : null
  }

  async add(record: ApplicationRecord, spent: SpentNonce): Promise<ApplicationRecord> {
    const open = this.#records.find(
      (other) => other.ensName === record.ensName && other.status !== 'rejected',
    )
    if (open) throw nameTaken(open.id, record.ensName)
    const recent = this.#records.filter(
      (other) => spent.now - Date.parse(other.submittedAt) < HOUR_MS,
    )
    const fromAccount = recent.filter((other) => other.ownerAccount === record.ownerAccount)
    if (fromAccount.length >= PER_ACCOUNT_PER_HOUR || recent.length >= ALL_PER_HOUR) {
      throw tooManyApplications()
    }
    this.#nonces.refuseSpent(spent.nonce)
    if (this.#records.some((other) => other.id === record.id)) {
      throw new Error(`application ${record.id} is already saved`)
    }
    this.#records.push(structuredClone(record))
    this.#nonces.keep(spent)
    return structuredClone(record)
  }

  async decide(id: string, decision: Decision, now: number): Promise<ApplicationRecord> {
    const index = this.#records.findIndex((candidate) => candidate.id === id)
    const record = this.#records[index]
    if (!record) throw unknownApplication(id)
    const next = decided(record, decision, now)
    this.#records[index] = next
    return structuredClone(next)
  }
}

export class MemoryUploadStore implements UploadStore {
  readonly #nonces: MemoryNonceBook
  readonly #files = new Map<string, Buffer>()

  constructor(nonces: MemoryNonceBook) {
    this.#nonces = nonces
  }

  async write(kind: Kind, grantId: string, bytes: Uint8Array, spent?: SpentNonce): Promise<void> {
    if (spent) this.#nonces.refuseSpent(spent.nonce)
    if (bytes.length > MAX_UPLOAD_BYTES) {
      throw new Error(`an upload is at most ${MAX_UPLOAD_BYTES} bytes`)
    }
    this.#files.set(`${kind}/${grantId}`, Buffer.from(bytes))
    if (spent) this.#nonces.keep(spent)
  }

  async read(kind: Kind, grantId: string): Promise<Buffer | null> {
    const bytes = this.#files.get(`${kind}/${grantId}`)
    return bytes ? Buffer.from(bytes) : null
  }
}
