import { existsSync, readFileSync } from 'node:fs'
import { entityIdPattern } from '@probono/shared'
import { grantIdPattern } from './grant-id.ts'
import { isRecord } from './records.ts'

export type GrantRecord = {
  grantId: string
  accountId: string
  labGrantKey: string
  labAccountId: string
}

const REGISTRY_VERSION = 1
const recordFields = ['grantId', 'accountId', 'labGrantKey', 'labAccountId'] as const
const publicKeyHex = /^[0-9a-f]{64}$|^[0-9a-f]{66}$/

export class RegistryError extends Error {
  override name = 'RegistryError'
}

const fieldPatterns: Record<keyof GrantRecord, RegExp> = {
  grantId: grantIdPattern,
  accountId: entityIdPattern,
  labGrantKey: publicKeyHex,
  labAccountId: entityIdPattern,
}

export function validateRecord(value: unknown): GrantRecord {
  if (!isRecord(value)) throw new RegistryError('registry record is not an object')
  const unknown = Object.keys(value).filter(
    (field) => !(recordFields as readonly string[]).includes(field),
  )
  if (unknown.length > 0) throw new RegistryError(`registry record has unknown fields ${unknown}`)
  const read = (field: keyof GrantRecord): string => {
    const fieldValue = value[field]
    if (typeof fieldValue !== 'string' || !fieldPatterns[field].test(fieldValue)) {
      throw new RegistryError(`registry record has an invalid ${field}: ${String(fieldValue)}`)
    }
    return fieldValue
  }
  return {
    grantId: read('grantId'),
    accountId: read('accountId'),
    labGrantKey: read('labGrantKey'),
    labAccountId: read('labAccountId'),
  }
}

function parseRegistry(text: string, path: string): GrantRecord[] {
  let document: unknown
  try {
    document = JSON.parse(text)
  } catch (error) {
    throw new RegistryError(`registry ${path} is not JSON`, { cause: error })
  }
  if (!isRecord(document)) throw new RegistryError(`registry ${path} is not an object`)
  const { version, grants } = document
  if (version !== REGISTRY_VERSION) {
    throw new RegistryError(
      `registry ${path} has version ${String(version)}, expected ${REGISTRY_VERSION}`,
    )
  }
  if (!Array.isArray(grants)) throw new RegistryError(`registry ${path} has no grants list`)
  return grants.map(validateRecord)
}

export function loadRegistry(path: string): GrantRecord[] {
  if (!existsSync(path)) return []
  return parseRegistry(readFileSync(path, 'utf8'), path)
}

function sortKey(record: GrantRecord): string {
  return recordFields.map((field) => record[field]).join('\u0000')
}

export function sameRegistry(left: readonly GrantRecord[], right: readonly GrantRecord[]): boolean {
  if (left.length !== right.length) return false
  const leftKeys = left.map(sortKey).sort()
  const rightKeys = right.map(sortKey).sort()
  return leftKeys.every((key, index) => key === rightKeys[index])
}

export function mergeRegistries(
  stored: readonly GrantRecord[],
  ledger: readonly GrantRecord[],
): GrantRecord[] {
  const fromLedger = new Map(ledger.map((record) => [record.grantId, record]))
  const merged = stored.map((record) => fromLedger.get(record.grantId) ?? record)
  const known = new Set(stored.map((record) => record.grantId))
  return [...merged, ...ledger.filter((record) => !known.has(record.grantId))]
}

export type OpeningTurn = {
  list: () => Promise<GrantRecord[]>
  find: (grantId: string) => Promise<GrantRecord | undefined>
  add: (record: GrantRecord) => Promise<void>
}

export type LedgerRead = { grants: readonly GrantRecord[] }

export type GrantRegistry = {
  list: () => Promise<GrantRecord[]>
  find: (grantId: string) => Promise<GrantRecord | undefined>
  inOpeningTurn: <T>(task: (turn: OpeningTurn) => Promise<T>) => Promise<T>
  replaceFromLedger: <R extends LedgerRead>(read: () => Promise<R>) => Promise<R>
  mergeLedger: (records: readonly GrantRecord[]) => Promise<void>
}

export function refuseDuplicate(
  existing: readonly GrantRecord[],
  record: GrantRecord,
): GrantRecord {
  const valid = validateRecord(record)
  if (existing.some((grant) => grant.grantId === valid.grantId)) {
    throw new RegistryError(`grant ${valid.grantId} is already registered`)
  }
  if (existing.some((grant) => grant.accountId === valid.accountId)) {
    throw new RegistryError(`account ${valid.accountId} is already registered`)
  }
  return valid
}

const whateverTheOutcome = (): void => undefined

export class MemoryGrantRegistry implements GrantRegistry {
  #grants: GrantRecord[] = []
  #tail: Promise<void> = Promise.resolve()

  async list(): Promise<GrantRecord[]> {
    return [...this.#grants]
  }

  async find(grantId: string): Promise<GrantRecord | undefined> {
    return this.#grants.find((grant) => grant.grantId === grantId)
  }

  inOpeningTurn<T>(task: (turn: OpeningTurn) => Promise<T>): Promise<T> {
    const turn: OpeningTurn = {
      list: () => this.list(),
      find: (grantId) => this.find(grantId),
      add: async (record) => {
        this.#grants = [...this.#grants, refuseDuplicate(this.#grants, record)]
      },
    }
    const current = this.#tail.then(() => task(turn))
    this.#tail = current.then(whateverTheOutcome, whateverTheOutcome)
    return current
  }

  async replaceFromLedger<R extends LedgerRead>(read: () => Promise<R>): Promise<R> {
    const result = await read()
    this.#grants = result.grants.map(validateRecord)
    return result
  }

  async mergeLedger(records: readonly GrantRecord[]): Promise<void> {
    this.#grants = mergeRegistries(this.#grants, records.map(validateRecord))
  }
}
