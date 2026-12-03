import type { DecisionAction } from './api'

const DAY_TIME = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  timeZone: 'UTC',
})
const DAY_TIME_SEC = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  timeZone: 'UTC',
})
const TIME = new Intl.DateTimeFormat('en-GB', {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  timeZone: 'UTC',
})

/** "3 Dec, 14:03 UTC", or "3 Dec, 14:03:52 UTC" with seconds */
export const formatDayTime = (iso: string, seconds = false) =>
  `${(seconds ? DAY_TIME_SEC : DAY_TIME).format(new Date(iso))} UTC`
/** "14:01:18 UTC" */
export const formatTime = (iso: string) => `${TIME.format(new Date(iso))} UTC`

/** 100 → "1.0%", 250 → "2.5%", 15 → "0.15%" */
export const formatBps = (bps: number) => `${(bps / 100).toFixed(2).replace(/0$/, '')}%`

/** How far `actual` fell below `expected`, in percent with two decimals. Bigint-safe. */
export function shortfallPercent(expected: bigint, actual: bigint): string {
  if (expected <= 0n) return '0.00%'
  const hundredthsOfBps = ((expected - actual) * 1_000_000n) / expected
  return `${(Number(hundredthsOfBps) / 10_000).toFixed(2)}%`
}

export const ACTION_LABELS: Record<DecisionAction, string> = {
  swap_full: 'Swap the full amount',
  swap_part: 'Swap part of the balance',
  wait: 'Wait for a better quote',
  skip: 'Skip, no swap needed',
}

/** Human names for the treasury policy rules. Unknown rules show their key. */
export const RULE_LABELS: Record<string, string> = {
  mandate: 'Mandate',
  onlyForVerifiedGrants: 'Verified grant',
  maxQuoteAgeSec: 'Fresh quote',
  maxSlippageBps: 'Slippage limit',
  maxDeviationBps: 'Price deviation',
  maxSwapHbar: 'Swap size',
  maxDailyHbar: 'Daily limit',
  minReserveHbar: 'HBAR reserve',
}

export const ruleLabel = (rule: string) => RULE_LABELS[rule] ?? rule
