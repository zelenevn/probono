import { hbarUnits, ToolsError, type ToolsReasonCode, usdcUnits } from '@probono/tools'
import { z } from 'zod'
import type { Backend } from './backend.ts'
import type { Role, ServerConfig } from './config.ts'
import { type Decision, decisionOf, intentOf, loggedInputs } from './decision-log.ts'
import { redactValue } from './redact.ts'
import {
  type Data,
  fromError,
  refused,
  type ServerReasonCode,
  succeeded,
  type ToolResult,
  type Transaction,
} from './results.ts'
import { type Asset, SessionCeilingError, type SessionLimits } from './session.ts'

export type Kind = 'read' | 'post' | 'spend'

export type Outcome = { data: Data; transactions?: Transaction[] }

export type ToolContext = {
  backend: Backend
  config: ServerConfig
  session: SessionLimits
  now: () => Date
  limit: bigint
  reserve: (amount: bigint) => void
  moved: (amount: bigint) => void
}

type Moving = { kind: 'spend'; asset: Asset } | { kind: 'read' | 'post'; asset?: never }

type ToolSpecOf<S extends z.ZodObject> = Moving & {
  name: string
  title: string
  description: string
  input: S
  textFields?: readonly (keyof z.output<S> & string)[]
  spendCap?: (input: z.output<S>) => bigint | undefined
  countsCall?: true
  beforeConnection?: true
  run: (input: z.output<S>, context: ToolContext) => Promise<Outcome>
}

export type ToolSpec = ToolSpecOf<z.ZodObject>

const assets: readonly Asset[] = ['usdc', 'hbar']

export function defineTool<S extends z.ZodObject>(spec: ToolSpecOf<S>): ToolSpec {
  if (spec.kind === 'spend' && !assets.includes(spec.asset)) {
    throw new Error(
      `${spec.name} moves money and must name the asset its ceiling counts: usdc or hbar`,
    )
  }
  return spec as unknown as ToolSpec
}

export type Runtime = {
  role: Role
  tools: readonly ToolSpec[]
  backend: Backend
  config: ServerConfig
  session: SessionLimits
  isPaused: () => boolean
  record: (decision: Decision) => Promise<void>
  now?: () => Date
  connected?: boolean
  refresh?: () => void
}

export class InputError extends Error {
  override name = 'InputError'
}

export class RefusedError extends Error {
  override name = 'RefusedError'
  readonly reason: ServerReasonCode

  constructor(reason: ServerReasonCode, message: string) {
    super(message)
    this.reason = reason
  }
}

export function hbarInput(text: string, field: string, allowZero = false): bigint {
  const tinybar = hbarUnits(text)
  if (tinybar === null || tinybar < 0n || (!allowZero && tinybar === 0n)) {
    throw new InputError(`${field} must be an HBAR amount with at most 8 decimals, like "2.5"`)
  }
  return tinybar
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

export const PAID_CALL_SEED = 0

export type PromptInput = { model: string; prompt: string; template: string; max_tokens: number }

export function promptRequest(input: PromptInput) {
  return {
    model: input.model,
    template: input.template,
    messages: [{ role: 'user' as const, content: input.prompt }],
    seed: PAID_CALL_SEED,
    temperature: 0 as const,
    maxTokens: input.max_tokens,
  }
}

const certainlyNotMoved: ReadonlySet<ToolsReasonCode> = new Set([
  'payment_failed',
  'payment_expired',
  'payment_invalid',
  'funding_failed',
  'swap_failed',
])

function movedBy(error: unknown): bigint {
  if (!(error instanceof ToolsError) || error.amount === undefined) return 0n
  return certainlyNotMoved.has(error.reason) ? 0n : error.amount
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function noReservation(): void {
  throw new SessionCeilingError('only money-moving tools reserve an amount')
}

async function spend(
  spec: ToolSpec,
  input: Record<string, unknown>,
  runtime: Runtime,
  context: Omit<ToolContext, 'limit' | 'reserve' | 'moved'>,
  writeBefore: () => Promise<void>,
): Promise<ToolResult> {
  const { session } = runtime
  const logFailure = session.logFailure()
  if (logFailure) return refused(spec.name, 'decision_log_failed', logFailure)
  const cap = spec.spendCap?.(input)
  if (spec.kind !== 'spend') throw new Error(`${spec.name} does not move money`)
  const { asset } = spec
  const taken = session.begin(cap, asset)
  if (!taken.ok) return refused(spec.name, taken.reason, taken.detail)
  const { ticket } = taken
  try {
    await writeBefore()
  } catch (error) {
    session.cancel(ticket)
    return refused(
      spec.name,
      'decision_log_failed',
      `the line before the call could not be written: ${messageOf(error)}`,
    )
  }
  let moved = 0n
  try {
    const outcome = await spec.run(input, {
      ...context,
      limit: cap ?? session.room(asset),
      reserve: (amount) => session.reserve(ticket, amount),
      moved: (amount) => {
        moved = amount
      },
    })
    session.settle(ticket, moved)
    return succeeded(spec.name, outcome.data, outcome.transactions)
  } catch (error) {
    const reported = movedBy(error)
    session.settle(ticket, reported > moved ? reported : moved)
    if (error instanceof SessionCeilingError) {
      return refused(spec.name, error.reason, error.message)
    }
    throw error
  }
}

async function counted(
  spec: ToolSpec,
  input: Record<string, unknown>,
  runtime: Runtime,
  context: Omit<ToolContext, 'limit' | 'reserve' | 'moved'>,
  writeBefore: () => Promise<void>,
): Promise<ToolResult> {
  const { session } = runtime
  const logFailure = session.logFailure()
  if (logFailure) return refused(spec.name, 'decision_log_failed', logFailure)
  const taken = session.beginCall()
  if (!taken.ok) return refused(spec.name, taken.reason, taken.detail)
  try {
    await writeBefore()
  } catch (error) {
    session.cancelCall()
    return refused(
      spec.name,
      'decision_log_failed',
      `the line before the call could not be written: ${messageOf(error)}`,
    )
  }
  const outcome = await spec.run(input, {
    ...context,
    limit: 0n,
    reserve: noReservation,
    moved: () => undefined,
  })
  return succeeded(spec.name, outcome.data, outcome.transactions)
}

async function guarded(
  spec: ToolSpec,
  input: Record<string, unknown>,
  runtime: Runtime,
  writeBefore: () => Promise<void>,
): Promise<ToolResult> {
  if (spec.kind !== 'read' && runtime.isPaused()) {
    return refused(spec.name, 'agent_paused', `the pause file ${runtime.config.pauseFile} exists`)
  }
  const context = {
    backend: runtime.backend,
    config: runtime.config,
    session: runtime.session,
    now: runtime.now ?? (() => new Date()),
  }
  if (spec.kind === 'spend') return spend(spec, input, runtime, context, writeBefore)
  if (spec.countsCall) return counted(spec, input, runtime, context, writeBefore)
  const outcome = await spec.run(input, {
    ...context,
    limit: 0n,
    reserve: noReservation,
    moved: () => undefined,
  })
  return succeeded(spec.name, outcome.data, outcome.transactions)
}

async function outcomeOf(
  spec: ToolSpec,
  raw: unknown,
  runtime: Runtime,
  writeBefore: () => Promise<void>,
): Promise<ToolResult> {
  if (runtime.connected === false && !spec.beforeConnection) {
    return refused(
      spec.name,
      'not_connected',
      `the ${runtime.role} agent has no account yet: no account is set and no connection file exists`,
    )
  }
  const parsed = spec.input.safeParse(raw ?? {})
  if (!parsed.success) return refused(spec.name, 'input_invalid', z.prettifyError(parsed.error))
  try {
    return await guarded(spec, parsed.data, runtime, writeBefore)
  } catch (error) {
    if (error instanceof InputError) return refused(spec.name, 'input_invalid', error.message)
    if (error instanceof RefusedError) return refused(spec.name, error.reason, error.message)
    return fromError(spec.name, error)
  }
}

function argsOf(raw: unknown): Record<string, unknown> {
  return raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
}

export async function callTool(name: string, raw: unknown, runtime: Runtime): Promise<ToolResult> {
  try {
    runtime.refresh?.()
  } catch (error) {
    return refused(name, 'config_invalid', messageOf(error))
  }
  const { secrets } = runtime.config
  const spec = runtime.tools.find((candidate) => candidate.name === name)
  const inputs = loggedInputs(argsOf(raw), spec?.textFields ?? [])
  const clock = runtime.now ?? (() => new Date())
  const write = (decision: Decision) => runtime.record(redactValue(decision, secrets))
  const writeBefore = () => write(intentOf(runtime.role, name, inputs, clock()))
  const result = spec
    ? await outcomeOf(spec, raw, runtime, writeBefore)
    : refused(name, 'tool_not_in_role', `the ${runtime.role} agent has no tool named ${name}`)
  const clean = redactValue(result, secrets)
  try {
    await write(decisionOf(runtime.role, inputs, clean, clock()))
  } catch (error) {
    const reason = redactValue(messageOf(error), secrets)
    runtime.session.breakLog(`the decision log could not be written after ${name}: ${reason}`)
    return {
      ...clean,
      notice: `The decision log could not be written (${reason}); this session refuses further money-moving calls.`,
    }
  }
  return clean
}
