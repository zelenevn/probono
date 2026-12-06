import { readFile } from 'node:fs/promises'
import type { InferenceRequest, TopicRead } from '@probono/shared'
import { ToolsError } from './errors.ts'
import { hashscanUrl } from './paid-call.ts'
import { wholeNumberPattern } from './patterns.ts'
import type { PlatformClient } from './platform.ts'
import type { ComposeRunner } from './provider-apply.ts'
import type { PostMessage, SubmitTransfer } from './publish.ts'
import type { SignerClient } from './signer-client.ts'
import type { TreasuryLedger } from './treasury.ts'
import { usdcUnits } from './usdc.ts'

export type ToolsContext = {
  env: Record<string, string | undefined>
  fetch?: typeof fetch
  signer?: SignerClient
  post?: PostMessage
  submit?: SubmitTransfer
  readTopic?: (topicId: string, fromSequence: number) => Promise<TopicRead>
  ledger?: TreasuryLedger
  platform?: PlatformClient
  compose?: ComposeRunner
}

export type CliContext = ToolsContext & {
  stdout: (line: string) => void
  stderr: (line: string) => void
}

export class UsageError extends Error {
  override name = 'UsageError'
}

export { formatUsdc } from './usdc.ts'

export function parseUsdc(text: string): bigint {
  const units = usdcUnits(text)
  if (units === null) throw new UsageError(`not a USDC amount: ${JSON.stringify(text)}`)
  return units
}

export function integerOption(text: string | undefined, name: string, fallback?: number): number {
  if (text === undefined) {
    if (fallback === undefined) throw new UsageError(`--${name} is required`)
    return fallback
  }
  if (!wholeNumberPattern.test(text) || !Number.isSafeInteger(Number(text))) {
    throw new UsageError(`--${name} must be a whole number`)
  }
  return Number(text)
}

export function required(value: string | undefined, name: string): string {
  if (value === undefined || value === '') throw new UsageError(`--${name} is required`)
  return value
}

export type RequestOptions = {
  request?: string
  prompt?: string
  model?: string
  template?: string
  seed?: string
  'max-tokens'?: string
}

export function checkRequestSource(values: RequestOptions): void {
  if ((values.prompt === undefined) === (values.request === undefined)) {
    throw new UsageError('give exactly one of --prompt and --request')
  }
}

export async function buildRequest(values: RequestOptions): Promise<InferenceRequest> {
  if (values.request !== undefined) {
    return JSON.parse(await readFile(values.request, 'utf8')) as InferenceRequest
  }
  if (!values.model) throw new UsageError('--model is required with --prompt')
  if (!values.template) throw new UsageError('--template is required with --prompt')
  return {
    model: values.model,
    template: values.template,
    messages: [{ role: 'user', content: values.prompt ?? '' }],
    seed: integerOption(values.seed, 'seed', 0),
    temperature: 0,
    maxTokens: integerOption(values['max-tokens'], 'max-tokens', 256),
  }
}

export function assertTestnet(env: CliContext['env']): void {
  const network = env.HEDERA_NETWORK
  if (network !== undefined && network !== '' && network !== 'testnet') {
    throw new ToolsError('quote_invalid', `HEDERA_NETWORK is ${network}; only testnet is allowed`)
  }
}

export function configured(env: CliContext['env'], name: string): string | undefined {
  const value = env[name]?.trim()
  return value && !value.includes('xxxxx') ? value : undefined
}

export function reportFailure(error: unknown, context: CliContext, usage: string): number {
  if (error instanceof UsageError) {
    context.stderr(`error: ${error.message}`)
    context.stderr(usage)
    return 2
  }
  if (error instanceof ToolsError) {
    context.stderr(`error ${error.reason}: ${error.detail}`)
    if (error.transactionId) {
      context.stderr(`transaction ${error.transactionId}`)
      context.stderr(`hashscan    ${hashscanUrl(error.transactionId)}`)
    }
    return 1
  }
  context.stderr(`error: ${error instanceof Error ? error.message : String(error)}`)
  return 1
}
