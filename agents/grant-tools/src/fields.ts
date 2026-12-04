import type { ToolsError } from '@probono/tools'
import { z } from 'zod'

export const REFUSALS_ARE_RESULTS =
  'A refusal is a normal result with ok false, a reason code and a next step; read them before acting.'

export const grantId = z
  .string()
  .min(4)
  .max(40)
  .describe('The grant ID, like grant-0123456789abcdef')

export const providerName = z
  .string()
  .min(1)
  .describe('The provider’s name, like node-1.probono.eth, as listed in the name directory')

export const model = z.string().min(1).max(64).describe('The model ID the provider sells')

export const question = {
  provider: providerName,
  model,
  prompt: z.string().min(1).max(50_000).describe('The whole task; the model sees nothing else'),
  max_tokens: z
    .number()
    .int()
    .min(1)
    .max(4096)
    .default(256)
    .describe('Longest answer, default 256'),
  template: z.string().min(1).default('chatml').describe('Prompt template, default chatml'),
}

export const maxUsdc = z.string().describe('The most this call may cost, in USDC, like "0.01"')

export const afterSequence = z
  .number()
  .int()
  .min(0)
  .default(0)
  .describe('Only messages after this sequence number; default 0, the whole feed')

export const noInput = z.object({})

export function isoOfSeconds(seconds: number): string {
  return new Date(seconds * 1000).toISOString()
}

export function warningText(warning: ToolsError | undefined): string | null {
  return warning ? `${warning.reason}: ${warning.detail}` : null
}
