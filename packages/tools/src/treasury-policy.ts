import { readFile } from 'node:fs/promises'
import { canonicalize, sha256Hex } from '@probono/shared'
import { ToolsError } from './errors.ts'
import { isRecord } from './patterns.ts'

export const TREASURY_POLICY_ENV = 'PROBONO_TREASURY_POLICY'
export const TINYBAR_PER_HBAR = 100_000_000n
export const BPS = 10_000n
export const MAX_REASON_CHARS = 200

export const swapActions = ['full', 'partial', 'wait', 'skip'] as const
export type SwapAction = (typeof swapActions)[number]

export const policyRules = [
  'proposal',
  'verified_grants',
  'quote_age',
  'max_swap',
  'max_daily',
  'hbar_reserve',
  'max_deviation',
] as const
export type PolicyRule = (typeof policyRules)[number]

export type TreasuryPolicy = {
  maxSwap: bigint
  maxDaily: bigint
  maxSlippageBps: number
  maxDeviationBps: number
  maxQuoteAgeSeconds: number
  minReserve: bigint
  verifiedGrantsOnly: boolean
}

export type FundableRequest = {
  grantId: string
  gap: bigint
  allowed: bigint
  fundBy: number
  passed: boolean
}

export type SwapQuote = { hbarIn: bigint; usdcOut: bigint; at: number }

export type ReferenceRate = { centEquivalent: number; hbarEquivalent: number }

export type TreasuryInputs = {
  now: number
  hbarBalance: bigint
  usdcBalance: bigint
  requests: FundableRequest[]
  quote: SwapQuote
  reference: ReferenceRate
  swapped24h: bigint
}

export type Proposal = { action: SwapAction; amount: bigint; reason: string }

export type Verdict =
  | { verdict: 'approved'; minOut: bigint }
  | { verdict: 'rejected'; failedRule: PolicyRule; detail: string }

const policyFields = [
  'maxSwapHbar',
  'maxDailyHbar',
  'maxSlippageBps',
  'maxDeviationBps',
  'maxQuoteAgeSeconds',
  'minReserveHbar',
  'verifiedGrantsOnly',
]

const hbarText = /^(0|[1-9][0-9]*)(\.[0-9]{1,8})?$/

export function hbarUnits(text: string): bigint | null {
  if (!hbarText.test(text)) return null
  const [whole = '0', fraction = ''] = text.split('.')
  return BigInt(whole) * TINYBAR_PER_HBAR + BigInt(fraction.padEnd(8, '0'))
}

export function formatHbar(tinybar: bigint): string {
  const sign = tinybar < 0n ? '-' : ''
  const units = tinybar < 0n ? -tinybar : tinybar
  const fraction = (units % TINYBAR_PER_HBAR).toString().padStart(8, '0').replace(/0+$/, '')
  const whole = (units / TINYBAR_PER_HBAR).toString()
  return `${sign}${fraction ? `${whole}.${fraction}` : whole}`
}

function invalid(detail: string): never {
  throw new ToolsError('config_invalid', `the treasury policy ${detail}`)
}

function hbarField(document: Record<string, unknown>, name: string): bigint {
  const value = document[name]
  const units = typeof value === 'string' ? hbarUnits(value) : null
  if (units === null) invalid(`needs ${name} as an HBAR amount in a string, such as "2.5"`)
  return units
}

function wholeField(document: Record<string, unknown>, name: string, max: number): number {
  const value = document[name]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max) {
    invalid(`needs ${name} as a whole number from 0 to ${max}`)
  }
  return value
}

export function parseTreasuryPolicy(document: unknown): TreasuryPolicy {
  if (!isRecord(document)) invalid('must be a JSON object')
  const unknown = Object.keys(document).filter((field) => !policyFields.includes(field))
  if (unknown.length > 0) invalid(`has unknown fields: ${unknown.join(', ')}`)
  const missing = policyFields.filter((field) => !(field in document))
  if (missing.length > 0) invalid(`is missing ${missing.join(', ')}`)
  if (typeof document.verifiedGrantsOnly !== 'boolean')
    invalid('needs verifiedGrantsOnly as true or false')
  return {
    maxSwap: hbarField(document, 'maxSwapHbar'),
    maxDaily: hbarField(document, 'maxDailyHbar'),
    maxSlippageBps: wholeField(document, 'maxSlippageBps', 10_000),
    maxDeviationBps: wholeField(document, 'maxDeviationBps', 10_000),
    maxQuoteAgeSeconds: wholeField(document, 'maxQuoteAgeSeconds', 3_600),
    minReserve: hbarField(document, 'minReserveHbar'),
    verifiedGrantsOnly: document.verifiedGrantsOnly,
  }
}

export function policyDocument(policy: TreasuryPolicy) {
  return {
    maxSwapHbar: formatHbar(policy.maxSwap),
    maxDailyHbar: formatHbar(policy.maxDaily),
    maxSlippageBps: policy.maxSlippageBps,
    maxDeviationBps: policy.maxDeviationBps,
    maxQuoteAgeSeconds: policy.maxQuoteAgeSeconds,
    minReserveHbar: formatHbar(policy.minReserve),
    verifiedGrantsOnly: policy.verifiedGrantsOnly,
  }
}

export function policyHash(policy: TreasuryPolicy): string {
  return sha256Hex(canonicalize(policyDocument(policy)))
}

export function inputsDocument(inputs: TreasuryInputs) {
  return {
    now: inputs.now,
    hbarBalance: inputs.hbarBalance.toString(),
    usdcBalance: inputs.usdcBalance.toString(),
    requests: inputs.requests.map((request) => ({
      grantId: request.grantId,
      gap: request.gap.toString(),
      allowed: request.allowed.toString(),
      fundBy: request.fundBy,
      passed: request.passed,
    })),
    quote: {
      hbarIn: inputs.quote.hbarIn.toString(),
      usdcOut: inputs.quote.usdcOut.toString(),
      at: inputs.quote.at,
    },
    reference: inputs.reference,
    swapped24h: inputs.swapped24h.toString(),
  }
}

export function inputsHash(inputs: TreasuryInputs): string {
  return sha256Hex(canonicalize(inputsDocument(inputs)))
}

export async function loadTreasuryPolicy(path: string | undefined): Promise<TreasuryPolicy> {
  if (!path) invalid(`is not configured (${TREASURY_POLICY_ENV})`)
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch {
    return invalid(`cannot be read from ${path}`)
  }
  let document: unknown
  try {
    document = JSON.parse(text)
  } catch {
    return invalid(`in ${path} is not JSON`)
  }
  return parseTreasuryPolicy(document)
}

export function isSwap(action: SwapAction): boolean {
  return action === 'full' || action === 'partial'
}

export function smaller(first: bigint, second: bigint): bigint {
  if (first < second) return first
  return second
}

export function larger(first: bigint, second: bigint): bigint {
  if (first > second) return first
  return second
}

export function usdcNeeded(inputs: Pick<TreasuryInputs, 'requests' | 'usdcBalance'>): bigint {
  const fundable = inputs.requests
    .filter((request) => request.passed)
    .reduce((total, request) => total + smaller(request.gap, request.allowed), 0n)
  return fundable > inputs.usdcBalance ? fundable - inputs.usdcBalance : 0n
}

export function referenceOut(tinybar: bigint, reference: ReferenceRate): bigint {
  return (tinybar * BigInt(reference.centEquivalent)) / (BigInt(reference.hbarEquivalent) * 10_000n)
}

export function deviationBps(quote: SwapQuote, reference: ReferenceRate): bigint {
  const expected = referenceOut(quote.hbarIn, reference)
  if (expected === 0n) return BPS
  const difference = quote.usdcOut > expected ? quote.usdcOut - expected : expected - quote.usdcOut
  return (difference * BPS) / expected
}

export function minimumOut(usdcOut: bigint, slippageBps: number): bigint {
  return (usdcOut * (BPS - BigInt(slippageBps))) / BPS
}

function coverLimit(needed: bigint, slippageBps: number): bigint {
  return needed + (needed * BigInt(slippageBps) + BPS - 1n) / BPS
}

type Check = (proposal: Proposal, inputs: TreasuryInputs, policy: TreasuryPolicy) => string | null

function checkProposal(
  { action, amount, reason }: Proposal,
  inputs: TreasuryInputs,
): string | null {
  if (reason.trim().length === 0 || reason.length > MAX_REASON_CHARS) {
    return `the reason must be one sentence of 1 to ${MAX_REASON_CHARS} characters`
  }
  if (!isSwap(action))
    return amount === 0n ? null : `a proposal to ${action} swaps nothing, so its amount must be 0`
  if (amount <= 0n) return `a proposal to swap needs an amount above 0`
  if (inputs.quote.hbarIn !== amount) {
    return `the quote is for ${formatHbar(inputs.quote.hbarIn)} HBAR, not the proposed ${formatHbar(amount)} HBAR`
  }
  return null
}

function checkVerifiedGrants(
  _: Proposal,
  inputs: TreasuryInputs,
  policy: TreasuryPolicy,
): string | null {
  if (!policy.verifiedGrantsOnly) return null
  const needed = usdcNeeded(inputs)
  if (needed === 0n) {
    return 'no request that passed all five checks needs USDC that the donor does not already hold'
  }
  const limit = coverLimit(needed, policy.maxSlippageBps)
  if (inputs.quote.usdcOut > limit) {
    return `the swap would bring ${inputs.quote.usdcOut} micro-USDC; the verified requests need ${needed} (${limit} with the slippage allowance)`
  }
  return null
}

function checkQuoteAge(_: Proposal, inputs: TreasuryInputs, policy: TreasuryPolicy): string | null {
  const age = inputs.now - inputs.quote.at
  if (age < 0) return `the quote is dated ${-age} s in the future`
  if (age > policy.maxQuoteAgeSeconds) {
    return `the quote is ${age} s old; the limit is ${policy.maxQuoteAgeSeconds} s`
  }
  return null
}

function checkMaxSwap(
  { amount }: Proposal,
  _: TreasuryInputs,
  policy: TreasuryPolicy,
): string | null {
  if (amount <= policy.maxSwap) return null
  return `${formatHbar(amount)} HBAR is more than the largest single swap, ${formatHbar(policy.maxSwap)} HBAR`
}

function checkMaxDaily(
  { amount }: Proposal,
  inputs: TreasuryInputs,
  policy: TreasuryPolicy,
): string | null {
  if (inputs.swapped24h + amount <= policy.maxDaily) return null
  return `${formatHbar(inputs.swapped24h)} HBAR swapped in the last 24 hours plus ${formatHbar(amount)} HBAR is more than ${formatHbar(policy.maxDaily)} HBAR`
}

function checkReserve(
  { amount }: Proposal,
  inputs: TreasuryInputs,
  policy: TreasuryPolicy,
): string | null {
  if (inputs.hbarBalance - amount >= policy.minReserve) return null
  return `swapping ${formatHbar(amount)} of ${formatHbar(inputs.hbarBalance)} HBAR would leave less than the reserve of ${formatHbar(policy.minReserve)} HBAR`
}

function checkDeviation(
  _: Proposal,
  inputs: TreasuryInputs,
  policy: TreasuryPolicy,
): string | null {
  const deviation = deviationBps(inputs.quote, inputs.reference)
  if (deviation <= BigInt(policy.maxDeviationBps)) return null
  const expected = referenceOut(inputs.quote.hbarIn, inputs.reference)
  return `the quote of ${inputs.quote.usdcOut} micro-USDC is ${deviation} bps from the ${expected} that Hedera's exchange rate gives; the limit is ${policy.maxDeviationBps} bps`
}

const checks: Record<PolicyRule, Check> = {
  proposal: checkProposal,
  verified_grants: checkVerifiedGrants,
  quote_age: checkQuoteAge,
  max_swap: checkMaxSwap,
  max_daily: checkMaxDaily,
  hbar_reserve: checkReserve,
  max_deviation: checkDeviation,
}

export function decideSwap(
  proposal: Proposal,
  inputs: TreasuryInputs,
  policy: TreasuryPolicy,
): Verdict {
  const rules = isSwap(proposal.action) ? policyRules : (['proposal'] as const)
  for (const rule of rules) {
    const detail = checks[rule](proposal, inputs, policy)
    if (detail !== null) return { verdict: 'rejected', failedRule: rule, detail }
  }
  if (!isSwap(proposal.action)) return { verdict: 'approved', minOut: 0n }
  return { verdict: 'approved', minOut: minimumOut(inputs.quote.usdcOut, policy.maxSlippageBps) }
}
