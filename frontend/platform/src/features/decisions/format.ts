import type { Action } from './messages'

/** 100 → "1.0%", 250 → "2.5%", 15 → "0.15%" */
export const formatBps = (bps: number) => `${(bps / 100).toFixed(2).replace(/0$/, '')}%`

/**
 * `part` as a percentage of `whole`, truncated to `places` decimals. The division runs on
 * the bigints, so large amounts never pass through floating point. 0 when `whole` is 0.
 */
export function percentOf(part: bigint, whole: bigint, places = 1): number {
  if (whole <= 0n) return 0
  const scale = 10n ** BigInt(places)
  return Number((part * 100n * scale) / whole) / Number(scale)
}

/** How far `actual` fell below `expected`, in percent with two decimals. */
export const shortfallPercent = (expected: bigint, actual: bigint): string =>
  `${percentOf(expected - actual, expected, 4).toFixed(2)}%`

export const ACTION_LABELS: Record<Action, string> = {
  full: 'Swap the full amount',
  partial: 'Swap part of the balance',
  wait: 'Wait for a better quote',
  skip: 'Skip, no swap needed',
}

/** Human names for the treasury policy rules. Unknown rules show their key. */
export const RULE_LABELS: Record<string, string> = {
  // The donor agent's rule keys (agents/tools/src/treasury-policy.ts)
  proposal: 'Proposal',
  verified_grants: 'Verified grant',
  quote_age: 'Fresh quote',
  max_swap: 'Swap size',
  max_daily: 'Daily limit',
  hbar_reserve: 'HBAR reserve',
  max_deviation: 'Price deviation',
  // Sample records
  mandate: 'Mandate',
  onlyForVerifiedGrants: 'Verified grant',
  maxQuoteAgeSec: 'Fresh quote',
  maxSlippageBps: 'Slippage limit',
  maxDeviationBps: 'Price deviation',
  maxSwapHbar: 'Swap size',
  maxDailyHbar: 'Daily limit',
  minReserveHbar: 'HBAR reserve',
  slippage: 'Slippage limit',
}

export const ruleLabel = (rule: string) => RULE_LABELS[rule] ?? rule
