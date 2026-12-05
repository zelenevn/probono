import canonicalize from 'canonicalize'

// JSON Canonicalization Scheme (RFC 8785): the exact bytes the agents and the policy signer
// write for HCS messages and hash for forms. One implementation for the whole platform.

/** Canonical JSON text. Throws on values JSON cannot represent (undefined, functions, NaN). */
export function canonicalJson(value: unknown): string {
  const text = canonicalize(value)
  if (text === undefined) throw new Error('This value has no JSON form.')
  return text
}

/** Canonical JSON as UTF-8 bytes. */
export const canonicalBytes = (value: unknown): Uint8Array =>
  new TextEncoder().encode(canonicalJson(value))

const hex = (bytes: ArrayBuffer | Uint8Array) =>
  Array.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('')

/** Lowercase hex SHA-256 of bytes or of a string's UTF-8 bytes. */
export async function sha256Hex(data: string | Uint8Array | ArrayBuffer): Promise<string> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data
  return hex(await crypto.subtle.digest('SHA-256', bytes as BufferSource))
}
