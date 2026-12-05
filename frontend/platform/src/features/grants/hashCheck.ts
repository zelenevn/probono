import { sha256Hex } from '../../shared/canonical'

/**
 * "Check the hash": download the published file's bytes in the browser and compare their SHA-256
 * with the hash on the public record. A link that does not answer is reported as such, never as a
 * mismatch: only bytes that were actually read can fail to match.
 */
export type HashCheck =
  | { state: 'match'; actual: string; bytes: number }
  | { state: 'mismatch'; actual: string; bytes: number }
  | { state: 'unreachable'; reason: string }

export async function checkFileHash(
  url: string,
  expected: string,
  fetchFn: typeof fetch = fetch,
): Promise<HashCheck> {
  let response: Response
  try {
    response = await fetchFn(url, { cache: 'no-store' })
  } catch {
    return {
      state: 'unreachable',
      reason:
        'The address did not answer, or its server does not let a browser read the file (CORS). The hash could not be checked.',
    }
  }
  if (!response.ok) {
    return {
      state: 'unreachable',
      reason: `The address answered HTTP ${response.status}, so there were no bytes to check.`,
    }
  }
  let body: ArrayBuffer
  try {
    body = await response.arrayBuffer()
  } catch {
    return {
      state: 'unreachable',
      reason:
        'The download broke off before the whole file arrived. The hash could not be checked.',
    }
  }
  const actual = await sha256Hex(body)
  return {
    state: actual === expected.toLowerCase() ? 'match' : 'mismatch',
    actual,
    bytes: body.byteLength,
  }
}
