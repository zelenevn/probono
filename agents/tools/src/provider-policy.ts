import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { canonicalize, sha256Hex } from '@probono/shared'
import { ToolsError } from './errors.ts'
import { isRecord } from './patterns.ts'
import { formatUsdc, usdcUnits } from './usdc.ts'

export const PROVIDER_POLICY_ENV = 'PROBONO_PROVIDER_POLICY'
export const GATEWAY_UPSTREAM_TIMEOUT_SECONDS = 75
export const OUTPUT_TIERS = [256, 512, 1024, 2048, 4096] as const
export const taskClasses = [
  'summarise',
  'extract',
  'classify',
  'code',
  'reason',
  'general',
] as const

export type TaskClass = (typeof taskClasses)[number]

export type ProviderPolicy = {
  costPerHour: bigint
  feePerCall: bigint
  minUnitPrice: bigint
  maxUnitPrice: bigint
  defaultUnitPrice: bigint
  undercutBps: number
  minMarginBps: number
  lookbackHours: number
  referenceTierTokens: number
  maxModelGb: number
  maxAnswerSeconds: number
  maxInFlight: number
  settleSeconds: number
  substitutionWeight: number
  minSwitchGainBps: number
  maxDecisionAgeSeconds: number
  allowedModels: string[] | null
}

export type CatalogModel = {
  tag: string
  sizeGb: number
  parametersBillions: number
  tasks: TaskClass[]
}

const required = [
  'costPerHourUsdc',
  'minUnitPriceUsdc',
  'maxUnitPriceUsdc',
  'defaultUnitPriceUsdc',
  'maxModelGb',
]

const optional = [
  'feePerCallUsdc',
  'undercutBps',
  'minMarginBps',
  'lookbackHours',
  'referenceTierTokens',
  'maxAnswerSeconds',
  'maxInFlight',
  'settleSeconds',
  'substitutionWeight',
  'minSwitchGainBps',
  'maxDecisionAgeSeconds',
  'allowedModels',
]

function invalid(detail: string): never {
  throw new ToolsError('config_invalid', `the provider policy ${detail}`)
}

function usdcField(document: Record<string, unknown>, name: string, fallback?: string): bigint {
  const value = document[name] ?? fallback
  const units = typeof value === 'string' ? usdcUnits(value) : null
  if (units === null) invalid(`needs ${name} as a USDC amount in a string, such as "0.001"`)
  return units
}

function wholeField(
  document: Record<string, unknown>,
  name: string,
  fallback: number,
  least: number,
  most: number,
): number {
  const value = document[name] ?? fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < least || value > most) {
    invalid(`needs ${name} as a whole number from ${least} to ${most}`)
  }
  return value
}

function decimalField(
  document: Record<string, unknown>,
  name: string,
  fallback: number | undefined,
  places: number,
  range: { above?: number; least?: number; most: number },
): number {
  const value = document[name] ?? fallback
  const scaled = typeof value === 'number' ? value * 10 ** places : Number.NaN
  const inRange =
    typeof value === 'number' &&
    Number.isFinite(value) &&
    Math.abs(scaled - Math.round(scaled)) < 1e-6 &&
    value <= range.most &&
    (range.above === undefined || value > range.above) &&
    (range.least === undefined || value >= range.least)
  if (!inRange) {
    const low = range.above !== undefined ? `above ${range.above}` : `from ${range.least}`
    invalid(`needs ${name} as a number ${low} to ${range.most}, with at most ${places} decimals`)
  }
  return value as number
}

function allowedField(document: Record<string, unknown>): string[] | null {
  const value = document.allowedModels
  if (value === undefined) return null
  const valid =
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((tag) => typeof tag === 'string' && tag.length > 0 && tag.length <= 64) &&
    new Set(value).size === value.length
  if (!valid) invalid('needs allowedModels as a list of distinct catalog model names')
  return [...(value as string[])]
}

export function parseProviderPolicy(document: unknown): ProviderPolicy {
  if (!isRecord(document)) invalid('must be a JSON object')
  const known = [...required, ...optional]
  const unknown = Object.keys(document).filter((field) => !known.includes(field))
  if (unknown.length > 0) invalid(`has unknown fields: ${unknown.join(', ')}`)
  const missing = required.filter((field) => !(field in document))
  if (missing.length > 0) invalid(`is missing ${missing.join(', ')}`)
  const minUnitPrice = usdcField(document, 'minUnitPriceUsdc')
  const maxUnitPrice = usdcField(document, 'maxUnitPriceUsdc')
  const defaultUnitPrice = usdcField(document, 'defaultUnitPriceUsdc')
  if (minUnitPrice === 0n || minUnitPrice > maxUnitPrice) {
    invalid('needs minUnitPriceUsdc above 0 and not above maxUnitPriceUsdc')
  }
  if (defaultUnitPrice < minUnitPrice || defaultUnitPrice > maxUnitPrice) {
    invalid('needs defaultUnitPriceUsdc between minUnitPriceUsdc and maxUnitPriceUsdc')
  }
  const referenceTierTokens = wholeField(document, 'referenceTierTokens', 512, 1, 4096)
  if (!(OUTPUT_TIERS as readonly number[]).includes(referenceTierTokens)) {
    invalid(`needs referenceTierTokens as one of ${OUTPUT_TIERS.join(', ')}`)
  }
  return {
    costPerHour: usdcField(document, 'costPerHourUsdc'),
    feePerCall: usdcField(document, 'feePerCallUsdc', '0'),
    minUnitPrice,
    maxUnitPrice,
    defaultUnitPrice,
    undercutBps: wholeField(document, 'undercutBps', 500, 0, 10_000),
    minMarginBps: wholeField(document, 'minMarginBps', 1_000, 0, 100_000),
    lookbackHours: wholeField(document, 'lookbackHours', 24, 1, 720),
    referenceTierTokens,
    maxModelGb: decimalField(document, 'maxModelGb', undefined, 2, { above: 0, most: 1_000 }),
    maxAnswerSeconds: wholeField(
      document,
      'maxAnswerSeconds',
      60,
      1,
      GATEWAY_UPSTREAM_TIMEOUT_SECONDS - 1,
    ),
    maxInFlight: wholeField(document, 'maxInFlight', 1, 1, 64),
    settleSeconds: decimalField(document, 'settleSeconds', 4.5, 3, { least: 0, most: 60 }),
    substitutionWeight: decimalField(document, 'substitutionWeight', 0.2, 4, {
      least: 0,
      most: 0.5,
    }),
    minSwitchGainBps: wholeField(document, 'minSwitchGainBps', 2_000, 0, 100_000),
    maxDecisionAgeSeconds: wholeField(document, 'maxDecisionAgeSeconds', 600, 1, 86_400),
    allowedModels: allowedField(document),
  }
}

function policyDocument(policy: ProviderPolicy) {
  return {
    costPerHourUsdc: formatUsdc(policy.costPerHour),
    feePerCallUsdc: formatUsdc(policy.feePerCall),
    minUnitPriceUsdc: formatUsdc(policy.minUnitPrice),
    maxUnitPriceUsdc: formatUsdc(policy.maxUnitPrice),
    defaultUnitPriceUsdc: formatUsdc(policy.defaultUnitPrice),
    undercutBps: policy.undercutBps,
    minMarginBps: policy.minMarginBps,
    lookbackHours: policy.lookbackHours,
    referenceTierTokens: policy.referenceTierTokens,
    maxModelGb: String(policy.maxModelGb),
    maxAnswerSeconds: policy.maxAnswerSeconds,
    maxInFlight: policy.maxInFlight,
    settleSeconds: String(policy.settleSeconds),
    substitutionWeight: String(policy.substitutionWeight),
    minSwitchGainBps: policy.minSwitchGainBps,
    maxDecisionAgeSeconds: policy.maxDecisionAgeSeconds,
    ...(policy.allowedModels ? { allowedModels: policy.allowedModels } : {}),
  }
}

export function providerPolicyHash(policy: ProviderPolicy): string {
  return sha256Hex(canonicalize(policyDocument(policy)))
}

async function readJson(path: string, fail: (detail: string) => never): Promise<unknown> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch {
    return fail(`cannot be read from ${path}`)
  }
  try {
    return JSON.parse(text) as unknown
  } catch {
    return fail(`in ${path} is not JSON`)
  }
}

export async function loadProviderPolicy(path: string | undefined): Promise<ProviderPolicy> {
  if (!path) invalid(`is not configured (${PROVIDER_POLICY_ENV})`)
  return parseProviderPolicy(await readJson(path, invalid))
}

function catalogInvalid(detail: string): never {
  throw new ToolsError('config_invalid', `the provider catalog ${detail}`)
}

const catalogFields = ['tag', 'sizeGb', 'parametersBillions', 'tasks']

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

function catalogEntry(value: unknown, index: number): CatalogModel {
  if (!isRecord(value)) catalogInvalid(`entry ${index} is not an object`)
  const extra = Object.keys(value).filter((field) => !catalogFields.includes(field))
  if (extra.length > 0) catalogInvalid(`entry ${index} has unknown fields: ${extra.join(', ')}`)
  const { tag, sizeGb, parametersBillions, tasks } = value
  if (typeof tag !== 'string' || tag.length === 0 || tag.length > 64) {
    catalogInvalid(`entry ${index} needs a tag`)
  }
  if (!positive(sizeGb)) catalogInvalid(`${tag} needs sizeGb above 0`)
  if (!positive(parametersBillions)) catalogInvalid(`${tag} needs parametersBillions above 0`)
  const validTasks =
    Array.isArray(tasks) &&
    tasks.length > 0 &&
    tasks.every((task) => (taskClasses as readonly unknown[]).includes(task)) &&
    new Set(tasks).size === tasks.length
  if (!validTasks) catalogInvalid(`${tag} needs tasks from ${taskClasses.join(', ')}`)
  return { tag, sizeGb, parametersBillions, tasks: [...(tasks as TaskClass[])] }
}

export function parseCatalog(document: unknown): CatalogModel[] {
  if (!isRecord(document) || !Array.isArray(document.models) || document.models.length === 0) {
    catalogInvalid('must be an object with a non-empty models list')
  }
  const models = document.models.map(catalogEntry)
  const tags = models.map((model) => model.tag)
  if (new Set(tags).size !== tags.length) catalogInvalid('names a tag twice')
  return models
}

export function defaultCatalogPath(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', 'provider-catalog.json')
}

export async function loadCatalog(path: string = defaultCatalogPath()): Promise<CatalogModel[]> {
  return parseCatalog(await readJson(path, catalogInvalid))
}

export function catalogModels(policy: ProviderPolicy, catalog: CatalogModel[]): CatalogModel[] {
  const allowed = policy.allowedModels
  return allowed === null ? catalog : catalog.filter((model) => allowed.includes(model.tag))
}

export function assertAllowedInCatalog(policy: ProviderPolicy, catalog: CatalogModel[]): void {
  const tags = new Set(catalog.map((model) => model.tag))
  const outside = (policy.allowedModels ?? []).filter((tag) => !tags.has(tag))
  if (outside.length > 0) invalid(`allows models outside the catalog: ${outside.join(', ')}`)
}
