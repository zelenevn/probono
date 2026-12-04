import { describe, expect, it } from 'vitest'
import { toMirrorTxId, toSdkTxId } from './txid.ts'

const fromDecisionRecord = [
  ['0.0.7162784@1796375473.285836711', '0.0.7162784-1796375473-285836711'],
  ['0.0.7162784@1796331822.098994921', '0.0.7162784-1796331822-098994921'],
  ['0.0.11700642@1796375104.992618021', '0.0.11700642-1796375104-992618021'],
  ['0.0.9185802@1796331826.096685285', '0.0.9185802-1796331826-096685285'],
] as const

describe('transaction id converters', () => {
  it.each(fromDecisionRecord)('%s <-> %s', (sdk, mirror) => {
    expect(toMirrorTxId(sdk)).toBe(mirror)
    expect(toSdkTxId(mirror)).toBe(sdk)
  })

  it('pads short nanoseconds to nine digits', () => {
    expect(toMirrorTxId('0.0.5@1796375473.5')).toBe('0.0.5-1796375473-000000005')
  })

  it.each([
    'garbage',
    '0.0.5@1796375473',
    '0.0.5@1796375473.1234567890',
    '0.0.5@1796375473.5?scheduled',
    '0.0.5-1796375473-285836711',
  ])('refuses %s as an SDK id', (value) => {
    expect(() => toMirrorTxId(value)).toThrow()
  })

  it.each(['0.0.5@1796375473.285836711', '0.0.5-1796375473-5', '0.0.0-1-000000001'])(
    'refuses %s as a Mirror Node id',
    (value) => {
      expect(() => toSdkTxId(value)).toThrow()
    },
  )
})
