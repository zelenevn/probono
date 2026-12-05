import { describe, expect, it } from 'vitest'
import { sha256Hex } from '../../shared/canonical'
import { checkFileHash } from './hashCheck'

const bytes = new TextEncoder().encode('<html>report</html>')
const ok = (async () => new Response(bytes)) as typeof fetch

describe('checkFileHash', () => {
  it('matches the bytes it downloaded', async () => {
    const expected = await sha256Hex(bytes)
    expect(await checkFileHash('/r', expected.toUpperCase(), ok)).toEqual({
      state: 'match',
      actual: expected,
      bytes: bytes.length,
    })
  })

  it('reports a mismatch only for bytes it read', async () => {
    const result = await checkFileHash('/r', '0'.repeat(64), ok)
    expect(result.state).toBe('mismatch')
  })

  it('says the address did not answer on a network or CORS failure', async () => {
    const failing = (async () => {
      throw new TypeError('Failed to fetch')
    }) as typeof fetch
    const result = await checkFileHash('/r', '0'.repeat(64), failing)
    expect(result.state).toBe('unreachable')
  })

  it('says which HTTP status came back instead of calling it a mismatch', async () => {
    const missing = (async () => new Response('no', { status: 404 })) as typeof fetch
    const result = await checkFileHash('/r', '0'.repeat(64), missing)
    expect(result).toEqual({
      state: 'unreachable',
      reason: 'The address answered HTTP 404, so there were no bytes to check.',
    })
  })
})
