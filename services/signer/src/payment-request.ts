import { PublicKey } from '@hiero-ledger/sdk'
import { canonicalBytes, defsSchema } from '@probono/shared'
import { isRecord } from './records.ts'

export const MAX_CLOCK_SKEW_SECONDS = 60

export type PaymentRequest = {
  requestId: string
  grantId: string
  provider: string
  model: string
  amount: string
  asset: string
  payTo: string
  feePayer: string
  requestedAt: number
}

export type PaymentRequestRefusal =
  | 'invalid_request'
  | 'unauthorized'
  | 'stale_request'
  | 'request_id_reused'
  | 'too_many_requests'

const refusalStatus: Record<PaymentRequestRefusal, number> = {
  invalid_request: 400,
  unauthorized: 401,
  stale_request: 400,
  request_id_reused: 409,
  too_many_requests: 429,
}

export class PaymentRequestError extends Error {
  override name = 'PaymentRequestError'
  readonly code: PaymentRequestRefusal
  readonly status: number

  constructor(code: PaymentRequestRefusal, detail: string) {
    super(detail)
    this.code = code
    this.status = refusalStatus[code]
  }
}

const { $defs } = defsSchema
const MAX_MODEL_LENGTH = 64
const anyText = /^[\s\S]+$/

type StringField = Exclude<keyof PaymentRequest, 'requestedAt'>
type FieldRule = { pattern: RegExp; maxLength?: number }

const stringFields: Record<StringField, FieldRule> = {
  requestId: { pattern: new RegExp($defs.id.pattern) },
  grantId: { pattern: new RegExp($defs.id.pattern) },
  provider: { pattern: new RegExp($defs.agentName.pattern), maxLength: $defs.agentName.maxLength },
  model: { pattern: anyText, maxLength: MAX_MODEL_LENGTH },
  amount: { pattern: new RegExp($defs.amount.pattern) },
  asset: { pattern: new RegExp($defs.account.pattern) },
  payTo: { pattern: new RegExp($defs.account.pattern) },
  feePayer: { pattern: new RegExp($defs.account.pattern) },
}
const requestFields = [...Object.keys(stringFields), 'requestedAt']
const signatureHex = /^[0-9a-fA-F]{128}$/
const rawEd25519Hex = /^[0-9a-f]{64}$/

function invalid(detail: string): never {
  throw new PaymentRequestError('invalid_request', detail)
}

function followsRule(value: string, { pattern, maxLength }: FieldRule): boolean {
  return pattern.test(value) && (maxLength === undefined || value.length <= maxLength)
}

function readString(body: Record<string, unknown>, field: StringField): string {
  const value = body[field]
  if (typeof value !== 'string' || !followsRule(value, stringFields[field])) {
    invalid(`${field} is missing or malformed`)
  }
  return value
}

function readTime(body: Record<string, unknown>): number {
  const value = body.requestedAt
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    invalid('requestedAt must be a whole number of Unix seconds')
  }
  return value
}

export function parsePaymentRequest(body: unknown): PaymentRequest {
  if (!isRecord(body)) invalid('the body must be a JSON object')
  const unknown = Object.keys(body).filter((field) => !requestFields.includes(field))
  if (unknown.length > 0) invalid(`unknown fields: ${unknown.join(', ')}`)
  return {
    requestId: readString(body, 'requestId'),
    grantId: readString(body, 'grantId'),
    provider: readString(body, 'provider'),
    model: readString(body, 'model'),
    amount: readString(body, 'amount'),
    asset: readString(body, 'asset'),
    payTo: readString(body, 'payTo'),
    feePayer: readString(body, 'feePayer'),
    requestedAt: readTime(body),
  }
}

function labPublicKey(labGrantKeyHex: string): PublicKey {
  return rawEd25519Hex.test(labGrantKeyHex)
    ? PublicKey.fromStringED25519(labGrantKeyHex)
    : PublicKey.fromStringECDSA(labGrantKeyHex)
}

export function verifyLabSignature(
  request: PaymentRequest,
  signature: string | undefined,
  labGrantKeyHex: string,
): boolean {
  if (signature === undefined || !signatureHex.test(signature)) return false
  try {
    return labPublicKey(labGrantKeyHex).verify(
      canonicalBytes(request),
      Buffer.from(signature, 'hex'),
    )
  } catch {
    return false
  }
}

export function isStale(requestedAt: number, now: number): boolean {
  return Math.abs(requestedAt - now) > MAX_CLOCK_SKEW_SECONDS
}
