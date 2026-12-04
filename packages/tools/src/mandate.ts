import { readFile } from 'node:fs/promises'
import { ToolsError } from './errors.ts'
import { usdcUnits } from './usdc.ts'

export const MANDATE_ENV = 'PROBONO_DONOR_MANDATE'

export type Mandate = { maxPerGrant: bigint; maxSharePercent: number; totalBudget: bigint }

export type Given = { total: bigint; toGrant: bigint }

export type MandateLimit = keyof Mandate

export type MandateRoom = {
  allowed: bigint
  binding: MandateLimit
  limits: Record<MandateLimit, bigint>
}

const fields = ['maxPerGrantUsdc', 'maxSharePercent', 'totalBudgetUsdc']

function invalid(detail: string): never {
  throw new ToolsError('config_invalid', `the donor mandate ${detail}`)
}

function usdcField(value: unknown, name: string): bigint {
  const units = typeof value === 'string' ? usdcUnits(value) : null
  if (units === null) invalid(`needs ${name} as a USDC amount in a string, such as "0.05"`)
  return units
}

export function parseMandate(value: unknown): Mandate {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    invalid('must be a JSON object')
  }
  const record = value as Record<string, unknown>
  const unknown = Object.keys(record).filter((field) => !fields.includes(field))
  if (unknown.length > 0) invalid(`has unknown fields: ${unknown.join(', ')}`)
  const share = record.maxSharePercent
  if (typeof share !== 'number' || !Number.isInteger(share) || share < 1 || share > 100) {
    invalid('needs maxSharePercent as a whole number from 1 to 100')
  }
  return {
    maxPerGrant: usdcField(record.maxPerGrantUsdc, 'maxPerGrantUsdc'),
    maxSharePercent: share,
    totalBudget: usdcField(record.totalBudgetUsdc, 'totalBudgetUsdc'),
  }
}

export async function loadMandate(path: string | undefined): Promise<Mandate> {
  if (!path) invalid(`is not configured (${MANDATE_ENV})`)
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch {
    return invalid(`cannot be read from ${path}`)
  }
  try {
    return parseMandate(JSON.parse(text))
  } catch (error) {
    if (error instanceof ToolsError) throw error
    return invalid(`in ${path} is not JSON`)
  }
}

function left(limit: bigint, used: bigint): bigint {
  return limit > used ? limit - used : 0n
}

export function mandateRoom(mandate: Mandate, budget: bigint, given: Given): MandateRoom {
  const limits: Record<MandateLimit, bigint> = {
    maxPerGrant: left(mandate.maxPerGrant, given.toGrant),
    maxSharePercent: left((budget * BigInt(mandate.maxSharePercent)) / 100n, given.toGrant),
    totalBudget: left(mandate.totalBudget, given.total),
  }
  const order: MandateLimit[] = ['maxPerGrant', 'maxSharePercent', 'totalBudget']
  const binding = order.reduce((tightest, limit) =>
    limits[limit] < limits[tightest] ? limit : tightest,
  )
  return { allowed: limits[binding], binding, limits }
}
