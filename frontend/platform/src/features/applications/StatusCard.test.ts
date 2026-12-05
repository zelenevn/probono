import { describe, expect, it } from 'vitest'
import { ensTransactionHash } from './StatusCard'

describe('ensTransactionHash', () => {
  it('links only a real transaction hash', () => {
    const hash = `0x${'ab'.repeat(32)}`
    expect(ensTransactionHash(hash)).toBe(hash)
    expect(ensTransactionHash(null)).toBeNull()
    expect(ensTransactionHash('')).toBeNull()
    expect(ensTransactionHash('pending')).toBeNull()
  })
})
