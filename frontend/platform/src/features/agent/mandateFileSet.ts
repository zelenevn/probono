// The donor agent's two files. The agent tools refuse any other field and these shapes:
//   mandate.json         parseMandate in agents/tools/src/mandate.ts
//   treasury-policy.json parseTreasuryPolicy in agents/tools/src/treasury-policy.ts
// Amounts are decimal strings (USDC up to 6 decimals, HBAR up to 8, no leading zeros), the rest
// whole numbers. Research fields are not part of either file: the agent does not apply them.

export const MANDATE_FIELDS = ['maxPerGrantUsdc', 'maxSharePercent', 'totalBudgetUsdc'] as const
export const TREASURY_POLICY_FIELDS = [
  'maxSwapHbar',
  'maxDailyHbar',
  'maxSlippageBps',
  'maxDeviationBps',
  'maxQuoteAgeSeconds',
  'minReserveHbar',
  'verifiedGrantsOnly',
] as const

export type MandateFile = {
  maxPerGrantUsdc: string
  maxSharePercent: number
  totalBudgetUsdc: string
}
export type TreasuryPolicyFile = {
  maxSwapHbar: string
  maxDailyHbar: string
  maxSlippageBps: number
  maxDeviationBps: number
  maxQuoteAgeSeconds: number
  minReserveHbar: string
  verifiedGrantsOnly: boolean
}

/** Form state: every text field as typed. */
export type FilesDraft = Record<
  Exclude<keyof (MandateFile & TreasuryPolicyFile), 'verifiedGrantsOnly'>,
  string
> & {
  verifiedGrantsOnly: boolean
}
export type DraftField = keyof FilesDraft

/** The example values from the plugin's README. */
export const DEFAULT_DRAFT: FilesDraft = {
  maxPerGrantUsdc: '0.05',
  maxSharePercent: '50',
  totalBudgetUsdc: '1.00',
  maxSwapHbar: '25',
  maxDailyHbar: '50',
  maxSlippageBps: '100',
  maxDeviationBps: '500',
  maxQuoteAgeSeconds: '120',
  minReserveHbar: '2',
  verifiedGrantsOnly: true,
}

// The same patterns as usdcUnits and hbarUnits in agents/tools.
export const USDC_TEXT = /^(0|[1-9][0-9]*)(\.[0-9]{1,6})?$/
export const HBAR_TEXT = /^(0|[1-9][0-9]*)(\.[0-9]{1,8})?$/
const WHOLE = /^(0|[1-9][0-9]*)$/

const units = (text: string, places: number) => {
  const [whole = '0', fraction = ''] = text.split('.')
  return BigInt(whole) * 10n ** BigInt(places) + BigInt(fraction.padEnd(places, '0') || '0')
}

const wholeIn = (text: string, min: number, max: number) =>
  WHOLE.test(text) && Number(text) >= min && Number(text) <= max

export type DraftErrors = Partial<Record<DraftField, string>>

export function validateFiles(draft: FilesDraft): DraftErrors {
  const errors: DraftErrors = {}
  const d = Object.fromEntries(
    Object.entries(draft).map(([k, v]) => [k, typeof v === 'string' ? v.trim() : v]),
  ) as FilesDraft
  const usdc = ['maxPerGrantUsdc', 'totalBudgetUsdc'] as const
  const hbar = ['maxSwapHbar', 'maxDailyHbar', 'minReserveHbar'] as const
  for (const f of usdc)
    if (!USDC_TEXT.test(d[f])) errors[f] = 'Enter a USDC amount like 0.05, up to 6 decimals.'
  for (const f of hbar)
    if (!HBAR_TEXT.test(d[f])) errors[f] = 'Enter an HBAR amount like 2.5, up to 8 decimals.'
  if (!wholeIn(d.maxSharePercent, 1, 100))
    errors.maxSharePercent = 'Enter a whole percent from 1 to 100.'
  for (const f of ['maxSlippageBps', 'maxDeviationBps'] as const)
    if (!wholeIn(d[f], 0, 10_000)) errors[f] = 'Enter whole basis points from 0 to 10000.'
  if (!wholeIn(d.maxQuoteAgeSeconds, 0, 3_600))
    errors.maxQuoteAgeSeconds = 'Enter whole seconds from 0 to 3600.'

  if (!errors.maxPerGrantUsdc && !errors.totalBudgetUsdc) {
    if (units(d.maxPerGrantUsdc, 6) > units(d.totalBudgetUsdc, 6))
      errors.maxPerGrantUsdc = 'The cap per grant cannot be more than the total budget.'
  }
  if (!errors.maxSwapHbar && !errors.maxDailyHbar) {
    if (units(d.maxSwapHbar, 8) > units(d.maxDailyHbar, 8))
      errors.maxSwapHbar = 'One swap cannot be more than the 24-hour limit.'
  }
  return errors
}

/** mandate.json: exactly the three fields parseMandate accepts. Call on a valid draft. */
export const mandateFile = (d: FilesDraft): MandateFile => ({
  maxPerGrantUsdc: d.maxPerGrantUsdc.trim(),
  maxSharePercent: Number(d.maxSharePercent.trim()),
  totalBudgetUsdc: d.totalBudgetUsdc.trim(),
})

/** treasury-policy.json: exactly the seven fields parseTreasuryPolicy accepts. */
export const treasuryPolicyFile = (d: FilesDraft): TreasuryPolicyFile => ({
  maxSwapHbar: d.maxSwapHbar.trim(),
  maxDailyHbar: d.maxDailyHbar.trim(),
  maxSlippageBps: Number(d.maxSlippageBps.trim()),
  maxDeviationBps: Number(d.maxDeviationBps.trim()),
  maxQuoteAgeSeconds: Number(d.maxQuoteAgeSeconds.trim()),
  minReserveHbar: d.minReserveHbar.trim(),
  verifiedGrantsOnly: d.verifiedGrantsOnly,
})

export const fileText = (value: object) => `${JSON.stringify(value, null, 2)}\n`
