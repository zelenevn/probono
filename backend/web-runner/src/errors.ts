export class HttpError extends Error {
  override name = 'HttpError'
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, detail: string) {
    super(detail)
    this.status = status
    this.code = code
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function payloadInvalid(detail: string): HttpError {
  return new HttpError(400, 'payload_invalid', detail)
}

export function exactFields(body: unknown, fields: readonly string[]): Record<string, unknown> {
  if (!isRecord(body)) throw payloadInvalid('the body must be a JSON object')
  const unknown = Object.keys(body).filter((field) => !fields.includes(field))
  if (unknown.length > 0) throw payloadInvalid(`unknown fields: ${unknown.join(', ')}`)
  return body
}

export class SettingsError extends Error {
  override name = 'SettingsError'
}
