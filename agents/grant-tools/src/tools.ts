import { ToolsError, usdcUnits } from '@probono/tools'
import { z } from 'zod'
import type { Backend } from './backend.ts'
import type { ServerConfig } from './config.ts'
import { decisionOf, loggedInputs } from './decision-log.ts'
import { redactValue } from './redact.ts'
import {
  type Data,
  fromError,
  refused,
  succeeded,
  type ToolResult,
  type Transaction,
} from './results.ts'
import type { SessionLimits } from './session.ts'

export type Kind = 'read' | 'post' | 'spend'

export type Outcome = { data: Data; transactions?: Transaction[]; spent?: bigint }

export type ToolContext = {
  backend: Backend
  config: ServerConfig
  session: SessionLimits
  limit: bigint
  now: () => Date
}

export type ToolSpec = {
  name: string
  title: string
  description: string
  kind: Kind
  input: z.ZodObject
  textFields?: readonly string[]
  spendCap?: (input: Record<string, unknown>) => bigint | undefined
  run: (input: Record<string, unknown>, context: ToolContext) => Promise<Outcome>
}

export type Runtime = {
  role: string
  tools: readonly ToolSpec[]
  backend: Backend
  config: ServerConfig
  session: SessionLimits
  isPaused: () => boolean
  record: (decision: ReturnType<typeof decisionOf>) => Promise<void>
  now?: () => Date
}

export class InputError extends Error {
  override name = 'InputError'
}

export function usdcInput(text: string, field: string): bigint {
  const units = usdcUnits(text)
  if (units === null || units <= 0n) {
    throw new InputError(
      `${field} must be a positive USDC amount with at most 6 decimals, like "0.05"`,
    )
  }
  return units
}

export function promptRequest(input: Record<string, unknown>) {
  return {
    model: String(input.model),
    template: typeof input.template === 'string' ? input.template : 'chatml',
    messages: [{ role: 'user' as const, content: String(input.prompt) }],
    seed: 0,
    temperature: 0 as const,
    maxTokens: typeof input.max_tokens === 'number' ? input.max_tokens : 256,
  }
}

const keptAfterFailure = new Set(['payment_failed', 'payment_expired', 'funding_failed'])

function spentDespiteFailure(error: unknown, hold: bigint): bigint {
  if (!(error instanceof ToolsError) || !error.transactionId) return 0n
  return keptAfterFailure.has(error.reason) ? 0n : hold
}

function inputFailure(name: string, error: z.ZodError): ToolResult {
  return refused(name, 'input_invalid', z.prettifyError(error))
}

async function guarded(
  spec: ToolSpec,
  input: Record<string, unknown>,
  runtime: Runtime,
): Promise<ToolResult> {
  if (spec.kind !== 'read' && runtime.isPaused()) {
    return refused(spec.name, 'agent_paused', `the pause file ${runtime.config.pauseFile} exists`)
  }
  const now = runtime.now ?? (() => new Date())
  const context = {
    backend: runtime.backend,
    config: runtime.config,
    session: runtime.session,
    now,
  }
  if (spec.kind !== 'spend') {
    const outcome = await spec.run(input, { ...context, limit: 0n })
    return succeeded(spec.name, outcome.data, outcome.transactions)
  }
  const taken = runtime.session.take(spec.spendCap?.(input))
  if (!taken.ok) return refused(spec.name, taken.reason, taken.detail)
  try {
    const outcome = await spec.run(input, { ...context, limit: taken.hold })
    runtime.session.settle(taken.hold, outcome.spent ?? 0n)
    return succeeded(spec.name, outcome.data, outcome.transactions)
  } catch (error) {
    runtime.session.settle(taken.hold, spentDespiteFailure(error, taken.hold))
    throw error
  }
}

async function outcomeOf(spec: ToolSpec, raw: unknown, runtime: Runtime): Promise<ToolResult> {
  const parsed = spec.input.safeParse(raw ?? {})
  if (!parsed.success) return inputFailure(spec.name, parsed.error)
  try {
    return await guarded(spec, parsed.data, runtime)
  } catch (error) {
    if (error instanceof InputError) return refused(spec.name, 'input_invalid', error.message)
    return fromError(spec.name, error)
  }
}

function argsOf(raw: unknown): Record<string, unknown> {
  return raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
}

export async function callTool(name: string, raw: unknown, runtime: Runtime): Promise<ToolResult> {
  const spec = runtime.tools.find((candidate) => candidate.name === name)
  const result = spec
    ? await outcomeOf(spec, raw, runtime)
    : refused(name, 'tool_not_in_role', `the ${runtime.role} agent has no tool named ${name}`)
  const clean = redactValue(result, runtime.config.secrets)
  const inputs = loggedInputs(argsOf(raw), spec?.textFields ?? [])
  const decision = decisionOf(runtime.role, inputs, clean, (runtime.now ?? (() => new Date()))())
  await runtime.record(redactValue(decision, runtime.config.secrets))
  return clean
}
