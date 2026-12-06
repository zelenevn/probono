import { describe, expect, it } from 'vitest'
import { shortTxId, toDisplayTxId, toMirrorTxId } from './txid'

describe('Hedera transaction IDs', () => {
  it('converts SDK form to Mirror Node form', () => {
    expect(toMirrorTxId('0.0.4823117@1764792000.123456789')).toBe(
      '0.0.4823117-1764792000-123456789',
    )
  })
  it('converts Mirror Node form to SDK form', () => {
    expect(toDisplayTxId('0.0.4823117-1764792000-000000042')).toBe(
      '0.0.4823117@1764792000.000000042',
    )
  })
  it('pads short nanoseconds', () => {
    expect(toMirrorTxId('0.0.5@1764792000.42')).toBe('0.0.5-1764792000-000000042')
  })
  it('is idempotent', () => {
    const mirror = '0.0.4823117-1764792000-123456789'
    expect(toMirrorTxId(mirror)).toBe(mirror)
    expect(toDisplayTxId(toDisplayTxId(mirror))).toBe(toDisplayTxId(mirror))
  })
  it('shortens either form for tables', () => {
    expect(shortTxId('0.0.7162784-1796511393-462292064')).toBe('0.0.7162784@…1393.46')
    expect(shortTxId('0.0.7162784@1796511393.000000042')).toBe('0.0.7162784@…1393.00')
  })
  it('rejects garbage', () => {
    expect(() => toMirrorTxId('0x1234')).toThrow()
  })
})
