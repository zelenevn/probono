import { entityIdPattern } from '@probono/shared'
import { isRecord } from './errors.ts'
import { readJsonFile, writeJsonFile } from './json-file.ts'
import { oneAtATime } from './one-at-a-time.ts'

export type GrantRecord = {
  grantId: string
  accountId: string
  labAccountId: string
  labName: string
  transactionId: string | null
  openedAt: string
}

export type PendingGrant = {
  publicKeyHex: string
  keyPath: string
  labAccountId: string
  labName: string
  startedAt: string
  grantId: string | null
  accountId: string | null
  transactionId: string | null
}

type Stored = { grants: GrantRecord[]; pending: PendingGrant[] }

const nullableText = (value: unknown) => value === null || typeof value === 'string'

function isGrantRecord(value: unknown): value is GrantRecord {
  return (
    isRecord(value) &&
    ['grantId', 'accountId', 'labAccountId', 'labName', 'openedAt'].every(
      (field) => typeof value[field] === 'string',
    ) &&
    nullableText(value.transactionId) &&
    entityIdPattern.test(value.accountId as string) &&
    entityIdPattern.test(value.labAccountId as string)
  )
}

function isPendingGrant(value: unknown): value is PendingGrant {
  return (
    isRecord(value) &&
    ['publicKeyHex', 'keyPath', 'labAccountId', 'labName', 'startedAt'].every(
      (field) => typeof value[field] === 'string',
    ) &&
    ['grantId', 'accountId', 'transactionId'].every((field) => nullableText(value[field]))
  )
}

export class GrantIndex {
  readonly #path: string
  #state: Stored
  readonly #save: (next: Stored) => Promise<void>

  private constructor(path: string, state: Stored) {
    this.#path = path
    this.#state = state
    this.#save = oneAtATime(async (next: Stored) => {
      await writeJsonFile(this.#path, next)
      this.#state = next
    })
  }

  static async open(path: string): Promise<GrantIndex> {
    const stored = await readJsonFile(path)
    if (stored === undefined) return new GrantIndex(path, { grants: [], pending: [] })
    const grants = isRecord(stored) ? stored.grants : undefined
    const pending = isRecord(stored) ? (stored.pending ?? []) : undefined
    if (
      !Array.isArray(grants) ||
      !grants.every(isGrantRecord) ||
      !Array.isArray(pending) ||
      !pending.every(isPendingGrant)
    ) {
      throw new Error(`${path} cannot be read: it is not a list of grants`)
    }
    return new GrantIndex(path, { grants: [...grants], pending: [...pending] })
  }

  add(record: GrantRecord): Promise<void> {
    return this.#save({ ...this.#state, grants: [...this.#state.grants, record] })
  }

  addPending(pending: PendingGrant): Promise<void> {
    return this.#save({ ...this.#state, pending: [...this.#state.pending, pending] })
  }

  updatePending(publicKeyHex: string, changes: Partial<PendingGrant>): Promise<void> {
    return this.#save({
      ...this.#state,
      pending: this.#state.pending.map((entry) =>
        entry.publicKeyHex === publicKeyHex ? { ...entry, ...changes } : entry,
      ),
    })
  }

  removePending(publicKeyHex: string): Promise<void> {
    return this.#save({
      ...this.#state,
      pending: this.#state.pending.filter((entry) => entry.publicKeyHex !== publicKeyHex),
    })
  }

  promote(publicKeyHex: string, record: GrantRecord): Promise<void> {
    return this.#save({
      grants: [...this.#state.grants, record],
      pending: this.#state.pending.filter((entry) => entry.publicKeyHex !== publicKeyHex),
    })
  }

  find(grantId: string): GrantRecord | undefined {
    return this.#state.grants.find((record) => record.grantId === grantId)
  }

  forAccount(labAccountId: string): GrantRecord[] {
    return this.#state.grants.filter((record) => record.labAccountId === labAccountId)
  }

  pendingFor(labAccountId: string): PendingGrant[] {
    return this.#state.pending.filter((entry) => entry.labAccountId === labAccountId)
  }

  knownGrantIds(): Set<string> {
    return new Set([
      ...this.#state.grants.map((record) => record.grantId),
      ...this.#state.pending.flatMap((entry) => (entry.grantId ? [entry.grantId] : [])),
    ])
  }
}
