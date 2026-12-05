import { entityIdPattern } from '@probono/shared'
import { isRecord } from './errors.ts'
import { readJsonFile, writeJsonFile } from './json-file.ts'
import { oneAtATime } from './one-at-a-time.ts'

export type GrantRecord = {
  grantId: string
  accountId: string
  labAccountId: string
  labName: string
  transactionId: string
  openedAt: string
}

const fields = ['grantId', 'accountId', 'labAccountId', 'labName', 'transactionId', 'openedAt']

function isGrantRecord(value: unknown): value is GrantRecord {
  return (
    isRecord(value) &&
    fields.every((field) => typeof value[field] === 'string') &&
    entityIdPattern.test(value.accountId as string) &&
    entityIdPattern.test(value.labAccountId as string)
  )
}

export class GrantIndex {
  readonly #path: string
  readonly #records: GrantRecord[]
  readonly #save: (records: GrantRecord[]) => Promise<void>

  private constructor(path: string, records: GrantRecord[]) {
    this.#path = path
    this.#records = records
    this.#save = oneAtATime((all: GrantRecord[]) => writeJsonFile(this.#path, { grants: all }))
  }

  static async open(path: string): Promise<GrantIndex> {
    const stored = await readJsonFile(path)
    if (stored === undefined) return new GrantIndex(path, [])
    const grants = isRecord(stored) ? stored.grants : undefined
    if (!Array.isArray(grants) || !grants.every(isGrantRecord)) {
      throw new Error(`${path} cannot be read: it is not a list of grants`)
    }
    return new GrantIndex(path, [...grants])
  }

  async add(record: GrantRecord): Promise<void> {
    this.#records.push(record)
    await this.#save([...this.#records])
  }

  find(grantId: string): GrantRecord | undefined {
    return this.#records.find((record) => record.grantId === grantId)
  }

  forAccount(labAccountId: string): GrantRecord[] {
    return this.#records.filter((record) => record.labAccountId === labAccountId)
  }
}
