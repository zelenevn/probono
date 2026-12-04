export const reasonCodes = [
  'too_large',
  'invalid_json',
  'not_an_object',
  'unsupported_version',
  'unknown_type',
  'schema_violation',
  'budget_mismatch',
  'deadline_order',
  'not_canonical',
] as const

export type ReasonCode = (typeof reasonCodes)[number]

export class MessageError extends Error {
  override name = 'MessageError'
  readonly reason: ReasonCode
  readonly detail: string

  constructor(reason: ReasonCode, detail: string) {
    super(`${reason}: ${detail}`)
    this.reason = reason
    this.detail = detail
  }
}
