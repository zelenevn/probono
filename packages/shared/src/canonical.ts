export class CanonicalError extends Error {
  override name = 'CanonicalError'
}

function canonicalString(value: string): string {
  if (!value.isWellFormed()) throw new CanonicalError('string contains a lone surrogate')
  return JSON.stringify(value)
}

function canonicalNumber(value: number): string {
  if (!Number.isSafeInteger(value)) {
    throw new CanonicalError(`only safe integers are allowed, got ${value}`)
  }
  return String(value)
}

function isPlainObject(value: object): value is Record<string, unknown> {
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function compareUtf16(a: string, b: string): number {
  if (a < b) return -1
  return a > b ? 1 : 0
}

function canonicalObject(value: Record<string, unknown>): string {
  const members = Object.keys(value)
    .sort(compareUtf16)
    .map((key) => `${canonicalString(key)}:${canonicalize(value[key])}`)
  return `{${members.join(',')}}`
}

export function canonicalize(value: unknown): string {
  switch (typeof value) {
    case 'string':
      return canonicalString(value)
    case 'number':
      return canonicalNumber(value)
    case 'boolean':
      return value ? 'true' : 'false'
    case 'object':
      if (value === null) throw new CanonicalError('null is not allowed')
      if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`
      if (isPlainObject(value)) return canonicalObject(value)
      throw new CanonicalError('only plain objects are allowed')
    default:
      throw new CanonicalError(`${typeof value} is not allowed`)
  }
}

export function canonicalBytes(value: unknown): Uint8Array {
  return new TextEncoder().encode(canonicalize(value))
}
