import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ToolsError } from './errors.ts'
import { isRecord } from './patterns.ts'
import type { TierPrice } from './serving-decision.ts'

export const PROVIDER_DIR_ENV = 'PROBONO_PROVIDER_DIR'

export type ServingRecord = {
  model: string
  prices: TierPrice[]
  maxInFlight: number
  decisionId: string
  expected: { callsPerHour: string; profitPerHour: string }
  costPerHourUsdc: string
  appliedAt: string
}

export function providerDirOf(env: Record<string, string | undefined>): string {
  const fromEnv = env[PROVIDER_DIR_ENV]?.trim()
  if (fromEnv) return resolve(fromEnv)
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '.provider')
}

export const benchmarksPathOf = (dir: string): string => join(dir, 'benchmarks.json')
export const servingPathOf = (dir: string): string => join(dir, 'serving.json')
export const decisionsDirOf = (dir: string): string => join(dir, 'decisions')

export async function readJsonFile(path: string): Promise<unknown | null> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new ToolsError('record_failed', `cannot read ${path}`, { cause: error })
  }
  try {
    return JSON.parse(text) as unknown
  } catch (error) {
    throw new ToolsError('record_failed', `${path} is not JSON`, { cause: error })
  }
}

export type FileModes = { dir: number; file: number }

const privateModes: FileModes = { dir: 0o700, file: 0o600 }

export async function writeTextAtomic(
  path: string,
  text: string,
  modes: FileModes = privateModes,
): Promise<void> {
  try {
    await mkdir(dirname(path), { recursive: true, mode: modes.dir })
    const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`
    await writeFile(temporary, text, { mode: modes.file })
    await chmod(temporary, modes.file)
    await rename(temporary, path)
  } catch (error) {
    throw new ToolsError('record_failed', `cannot write ${path}`, { cause: error })
  }
}

export async function writeJsonAtomic(
  path: string,
  value: unknown,
  modes: FileModes = privateModes,
): Promise<void> {
  await writeTextAtomic(path, `${JSON.stringify(value, null, 2)}\n`, modes)
}

function isServing(value: unknown): value is ServingRecord {
  return (
    isRecord(value) &&
    typeof value.model === 'string' &&
    Array.isArray(value.prices) &&
    typeof value.decisionId === 'string' &&
    typeof value.appliedAt === 'string' &&
    typeof value.costPerHourUsdc === 'string' &&
    typeof value.maxInFlight === 'number' &&
    isRecord(value.expected)
  )
}

export async function readServing(dir: string): Promise<ServingRecord | null> {
  const path = servingPathOf(dir)
  const value = await readJsonFile(path)
  if (value === null) return null
  if (!isServing(value)) throw new ToolsError('record_failed', `${path} is not a serving record`)
  return value
}

export async function writeServing(dir: string, record: ServingRecord): Promise<void> {
  await writeJsonAtomic(servingPathOf(dir), record)
}
