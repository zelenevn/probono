import { describe, expect, it } from 'vitest'
import { ensName, hederaAccountId, hederaTxId } from './indexer'

describe('hederaTxId', () => {
  it('keeps the Mirror Node form', () => {
    expect(hederaTxId.parse('0.0.4823117-1764792000-123456789')).toBe(
      '0.0.4823117-1764792000-123456789',
    )
  })
  it('normalises the SDK form to the Mirror Node form', () => {
    expect(hederaTxId.parse('0.0.5@1764792000.42')).toBe('0.0.5-1764792000-000000042')
  })
  it.each(['', 'missing', '0x1234', '0.0.5@1764792000', '0.0.5-1764792000-1234567890'])(
    'rejects %j',
    (raw) => {
      expect(hederaTxId.safeParse(raw).success).toBe(false)
    },
  )
})

describe('hederaAccountId', () => {
  it('accepts shard.realm.num', () => {
    expect(hederaAccountId.parse('0.0.4823117')).toBe('0.0.4823117')
  })
  it.each(['', '0.0', '0.0.x', '0x1234', ' 0.0.1', '0.0.1-1764792000-1'])('rejects %j', (raw) => {
    expect(hederaAccountId.safeParse(raw).success).toBe(false)
  })
})

describe('ensName', () => {
  it('accepts lowercase names under .eth', () => {
    expect(ensName.parse('genomics-lab.labs.probono.eth')).toBe('genomics-lab.labs.probono.eth')
  })
  it.each(['', 'eth', 'Lab.probono.eth', 'lab.probono.com', 'lab..eth'])('rejects %j', (raw) => {
    expect(ensName.safeParse(raw).success).toBe(false)
  })
})
