import { formatUnits, parseUnits } from 'viem'
import { z } from 'zod'
import type { Mandate } from './api'

// The mandate the donor copies into the agent plugin. The platform never submits it.
// TODO(M3): confirm the format with the agent owners; field names follow the architecture.

export const RESEARCH_FIELDS: Record<string, string> = {
  climate: 'Climate',
  genomics: 'Genomics',
  'public-health': 'Public health',
  materials: 'Materials',
  neuroscience: 'Neuroscience',
  proteomics: 'Proteomics',
}

export const fieldLabel = (id: string) => RESEARCH_FIELDS[id] ?? id

const USDC_DECIMALS = 6
const HBAR_DECIMALS = 8

export type MandateDraft = {
  researchFields: string[]
  capPerGrant: string
  totalBudget: string
  maxSwapHbar: string
  maxDailyHbar: string
  minReserveHbar: string
  maxSlippageBps: string
  maxDeviationBps: string
  maxQuoteAgeSec: string
  onlyForVerifiedGrants: boolean
}

export type DraftField = keyof MandateDraft

export function draftFromMandate(m: Mandate): MandateDraft {
  const p = m.policy
  return {
    researchFields: m.researchFields,
    capPerGrant: formatUnits(m.capPerGrant.value, m.capPerGrant.decimals),
    totalBudget: formatUnits(m.totalBudget.value, m.totalBudget.decimals),
    maxSwapHbar: formatUnits(p.maxSwapHbar.value, p.maxSwapHbar.decimals),
    maxDailyHbar: formatUnits(p.maxDailyHbar.value, p.maxDailyHbar.decimals),
    minReserveHbar: formatUnits(p.minReserveHbar.value, p.minReserveHbar.decimals),
    maxSlippageBps: String(p.maxSlippageBps),
    maxDeviationBps: String(p.maxDeviationBps),
    maxQuoteAgeSec: String(p.maxQuoteAgeSec),
    onlyForVerifiedGrants: p.onlyForVerifiedGrants,
  }
}

const decimals = (places: number, what: string) =>
  z
    .string()
    .trim()
    .regex(
      new RegExp(`^\\d+(\\.\\d{1,${places}})?$`),
      `Enter ${what} with up to ${places} decimals.`,
    )

const bps = z
  .string()
  .trim()
  .regex(/^\d+$/, 'Enter whole basis points.')
  .refine((v) => Number(v) <= 10_000, 'At most 10000 basis points (100%).')

const draftSchema = z
  .object({
    researchFields: z.array(z.string()).min(1, 'Choose at least one research field.'),
    capPerGrant: decimals(USDC_DECIMALS, 'a USDC amount'),
    totalBudget: decimals(USDC_DECIMALS, 'a USDC amount'),
    maxSwapHbar: decimals(HBAR_DECIMALS, 'an HBAR amount'),
    maxDailyHbar: decimals(HBAR_DECIMALS, 'an HBAR amount'),
    minReserveHbar: decimals(HBAR_DECIMALS, 'an HBAR amount'),
    maxSlippageBps: bps,
    maxDeviationBps: bps,
    maxQuoteAgeSec: z
      .string()
      .trim()
      .regex(/^[1-9]\d*$/, 'Enter whole seconds, at least 1.'),
    onlyForVerifiedGrants: z.boolean(),
  })
  .superRefine((d, ctx) => {
    const ok = /^\d+(\.\d+)?$/
    if (
      ok.test(d.capPerGrant) &&
      ok.test(d.totalBudget) &&
      parseUnits(d.capPerGrant, USDC_DECIMALS) > parseUnits(d.totalBudget, USDC_DECIMALS)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['capPerGrant'],
        message: 'The cap per grant cannot exceed the total budget.',
      })
    }
    if (
      ok.test(d.maxSwapHbar) &&
      ok.test(d.maxDailyHbar) &&
      parseUnits(d.maxSwapHbar, HBAR_DECIMALS) > parseUnits(d.maxDailyHbar, HBAR_DECIMALS)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['maxSwapHbar'],
        message: 'One swap cannot exceed the daily limit.',
      })
    }
  })

export type DraftErrors = Partial<Record<DraftField, string>>

export function validateDraft(draft: MandateDraft): DraftErrors {
  const result = draftSchema.safeParse(draft)
  if (result.success) return {}
  const errors: DraftErrors = {}
  for (const issue of result.error.issues) {
    const field = issue.path[0] as DraftField | undefined
    if (field && !errors[field]) errors[field] = issue.message
  }
  return errors
}

/** The JSON the donor pastes into the agent plugin. */
export function mandateJson(donor: string, d: MandateDraft): string {
  return JSON.stringify(
    {
      donor,
      researchFields: d.researchFields,
      capPerGrantUsdc: d.capPerGrant.trim(),
      totalBudgetUsdc: d.totalBudget.trim(),
      policy: {
        maxSwapHbar: d.maxSwapHbar.trim(),
        maxDailyHbar: d.maxDailyHbar.trim(),
        maxSlippageBps: Number(d.maxSlippageBps),
        maxDeviationBps: Number(d.maxDeviationBps),
        maxQuoteAgeSec: Number(d.maxQuoteAgeSec),
        minReserveHbar: d.minReserveHbar.trim(),
        onlyForVerifiedGrants: d.onlyForVerifiedGrants,
      },
    },
    null,
    2,
  )
}
