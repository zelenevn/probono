import { existsSync, readFileSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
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
const JSON_INDENT = 2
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

function validateRecord(value: unknown): GrantRecord {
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

export async function saveRegistry(path: string, grants: readonly GrantRecord[]): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.tmp`
  const document = { version: REGISTRY_VERSION, grants }
  try {
    await writeFile(temporary, `${JSON.stringify(document, null, JSON_INDENT)}\n`)
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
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
  file: readonly GrantRecord[],
  ledger: readonly GrantRecord[],
): GrantRecord[] {
  const fromLedger = new Map(ledger.map((record) => [record.grantId, record]))
  const merged = file.map((record) => fromLedger.get(record.grantId) ?? record)
  const known = new Set(file.map((record) => record.grantId))
  return [...merged, ...ledger.filter((record) => !known.has(record.grantId))]
}

export class GrantRegistry {
  readonly path: string
  #grants: GrantRecord[]

  private constructor(path: string, grants: GrantRecord[]) {
    this.path = path
    this.#grants = grants
  }

  static open(path: string): GrantRegistry {
    return new GrantRegistry(path, loadRegistry(path))
  }

  static async fromRecordsAndSave(
    path: string,
    records: readonly GrantRecord[],
  ): Promise<GrantRegistry> {
    const grants = records.map(validateRecord)
    await saveRegistry(path, grants)
    return new GrantRegistry(path, grants)
  }

  list(): GrantRecord[] {
    return [...this.#grants]
  }

  find(grantId: string): GrantRecord | undefined {
    return this.#grants.find((grant) => grant.grantId === grantId)
  }

  async add(record: GrantRecord): Promise<void> {
    const valid = validateRecord(record)
    if (this.find(valid.grantId)) {
      throw new RegistryError(`grant ${valid.grantId} is already registered`)
    }
    if (this.#grants.some((grant) => grant.accountId === valid.accountId)) {
      throw new RegistryError(`account ${valid.accountId} is already registered`)
    }
    const next = [...this.#grants, valid]
    await saveRegistry(this.path, next)
    this.#grants = next
  }
}
