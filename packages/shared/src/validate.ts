import { CanonicalError, canonicalize } from './canonical.ts'
import type { GrantRequest, Message } from './generated.ts'
import { MessageError, type ReasonCode } from './reasons.ts'
import { describeErrors, isMessageType, messageValidator } from './schemas.ts'

export const MAX_MESSAGE_BYTES = 1024

export type ValidationResult =
  | { ok: true; message: Message }
  | { ok: false; reason: ReasonCode; detail: string }

const fail = (reason: ReasonCode, detail: string): ValidationResult => ({
  ok: false,
  reason,
  detail,
})

export function checkBudget(request: Pick<GrantRequest, 'budget' | 'plan'>): boolean {
  const planned = request.plan.reduce(
    (sum, line) => sum + BigInt(line.calls) * BigInt(line.unitPrice),
    0n,
  )
  return planned === BigInt(request.budget)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function canonicalSize(value: unknown): number | CanonicalError {
  try {
    return new TextEncoder().encode(canonicalize(value)).length
  } catch (error) {
    if (error instanceof CanonicalError) return error
    throw error
  }
}

export function validateMessage(value: unknown): ValidationResult {
  if (!isRecord(value)) return fail('not_an_object', 'a message must be a JSON object')
  if (value.v !== 1)
    return fail('unsupported_version', `v must be 1, got ${JSON.stringify(value.v)}`)
  if (!isMessageType(value.type)) {
    return fail('unknown_type', `unknown message type ${JSON.stringify(value.type)}`)
  }
  const validate = messageValidator(value.type)
  if (!validate(value)) return fail('schema_violation', describeErrors(validate))
  const message = value as Message
  const size = canonicalSize(message)
  if (size instanceof CanonicalError) return fail('not_canonical', size.message)
  if (message.type === 'grant.request' && !checkBudget(message)) {
    return fail('budget_mismatch', `budget ${message.budget} is not the sum of calls × unitPrice`)
  }
  if (message.type === 'grant.request' && message.fundBy > message.spendBy) {
    return fail('deadline_order', `fundBy ${message.fundBy} is after spendBy ${message.spendBy}`)
  }
  if (size > MAX_MESSAGE_BYTES) {
    return fail('too_large', `${size} bytes, the limit is ${MAX_MESSAGE_BYTES}`)
  }
  return { ok: true, message }
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function parseJson(bytes: Uint8Array): { text: string; value: unknown } | string {
  try {
    const text = utf8.decode(bytes)
    return { text, value: JSON.parse(text) }
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

export function decodeMessage(bytes: Uint8Array): ValidationResult {
  if (bytes.length > MAX_MESSAGE_BYTES) {
    return fail('too_large', `${bytes.length} bytes, the limit is ${MAX_MESSAGE_BYTES}`)
  }
  const parsed = parseJson(bytes)
  if (typeof parsed === 'string') return fail('invalid_json', parsed)
  const result = validateMessage(parsed.value)
  if (result.ok && canonicalize(result.message) !== parsed.text) {
    return fail('not_canonical', 'the bytes are not the canonical JSON of the message')
  }
  return result
}

export function encodeMessage(message: Message): Uint8Array {
  const result = validateMessage(message)
  if (!result.ok) throw new MessageError(result.reason, result.detail)
  return new TextEncoder().encode(canonicalize(result.message))
}
