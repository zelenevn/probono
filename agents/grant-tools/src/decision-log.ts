import { createHash } from 'node:crypto'
import { appendFile, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { redactValue } from './redact.ts'
import type { ToolResult } from './results.ts'

export type Decision = {
  time: string
  role: string
  tool: string
  inputs: Record<string, unknown>
  ok: boolean
  reason: string | null
  transactions: string[]
}

export function loggedInputs(
  inputs: Record<string, unknown>,
  textFields: readonly string[],
): Record<string, unknown> {
  const logged: Record<string, unknown> = {}
  for (const [name, value] of Object.entries(inputs)) {
    logged[name] =
      textFields.includes(name) && typeof value === 'string'
        ? { chars: value.length, sha256: createHash('sha256').update(value).digest('hex') }
        : value
  }
  return logged
}

export function decisionOf(
  role: string,
  inputs: Record<string, unknown>,
  result: ToolResult,
  time: Date,
): Decision {
  return {
    time: time.toISOString(),
    role,
    tool: result.tool,
    inputs,
    ok: result.ok,
    reason: result.ok ? null : result.reason,
    transactions: result.transactions.map((entry) => entry.id),
  }
}

export async function appendDecision(
  path: string,
  decision: Decision,
  secrets: readonly string[],
): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  await appendFile(path, `${JSON.stringify(redactValue(decision, secrets))}\n`, { mode: 0o600 })
}
