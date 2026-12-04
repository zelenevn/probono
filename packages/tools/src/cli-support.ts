import { readFile } from 'node:fs/promises'
import { config, type InferenceRequest } from '@probono/shared'
import { ToolsError } from './errors.ts'
import { hashscanUrl } from './paid-call.ts'
import type { PostMessage } from './publish.ts'
import type { SignerClient } from './signer-client.ts'

export type CliContext = {
  env: Record<string, string | undefined>
  fetch?: typeof fetch
  signer?: SignerClient
  post?: PostMessage
  stdout: (line: string) => void
  stderr: (line: string) => void
}

export class UsageError extends Error {
  override name = 'UsageError'
}

const usdcText = /^(0|[1-9][0-9]*)(\.[0-9]{1,6})?$/
const wholeNumber = /^(0|[1-9][0-9]*)$/

export function parseUsdc(text: string): bigint {
  if (!usdcText.test(text)) throw new UsageError(`not a USDC amount: ${JSON.stringify(text)}`)
  const [whole = '0', fraction = ''] = text.split('.')
  const scale = 10n ** BigInt(config.usdc.decimals)
  return BigInt(whole) * scale + BigInt(fraction.padEnd(config.usdc.decimals, '0'))
}

export function formatUsdc(units: bigint): string {
  const scale = 10n ** BigInt(config.usdc.decimals)
  const fraction = (units % scale).toString().padStart(config.usdc.decimals, '0').replace(/0+$/, '')
  const whole = (units / scale).toString()
  return fraction ? `${whole}.${fraction}` : whole
}

export function integerOption(text: string | undefined, name: string, fallback?: number): number {
  if (text === undefined) {
    if (fallback === undefined) throw new UsageError(`--${name} is required`)
    return fallback
  }
  if (!wholeNumber.test(text) || !Number.isSafeInteger(Number(text))) {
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
