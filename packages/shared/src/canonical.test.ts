import { describe, expect, it } from 'vitest'
import { CanonicalError, canonicalize } from './canonical.ts'

describe('canonicalize', () => {
  it('sorts keys by UTF-16 code units at every depth', () => {
    expect(canonicalize({ b: 1, a: { d: true, c: [] }, A: '' })).toBe(
      '{"A":"","a":{"c":[],"d":true},"b":1}',
    )
  })

  it('orders a key above the BMP before U+FFFF, as UTF-16 does', () => {
    expect(canonicalize({ '￿': 1, '😀': 2 })).toBe('{"😀":2,"￿":1}')
  })

  it('emits non-ASCII, U+2028 and U+2029 and HTML characters raw', () => {
    expect(canonicalize('é  <>&😀')).toBe('"é  <>&😀"')
  })

  it('escapes quotes, backslashes and control characters the short way where one exists', () => {
    expect(canonicalize('"\\\b\f\n\r\t\u0000\u001f\u007f')).toBe(
      '"\\"\\\\\\b\\f\\n\\r\\t\\u0000\\u001f\u007f"',
    )
  })

  it('writes integers without exponent and -0 as 0', () => {
    expect(canonicalize([0, -0, 9007199254740991, -9007199254740991, 1e2])).toBe(
      '[0,0,9007199254740991,-9007199254740991,100]',
    )
  })

  it.each([
    ['null', null],
    ['a fraction', 1.5],
    ['an unsafe integer', 9007199254740992],
    ['infinity', Number.POSITIVE_INFINITY],
    ['undefined', undefined],
    ['a nested null', { a: [null] }],
    ['a lone high surrogate', '\ud800'],
    ['a lone low surrogate in a key', { '\udc00': 1 }],
    ['a bigint', 1n],
    ['a date', new Date(0)],
  ])('rejects %s', (_label, value) => {
    expect(() => canonicalize(value)).toThrow(CanonicalError)
  })
})
