import { describe, expect, it } from 'vitest'
import { isDerHex, withoutHexPrefix } from './hex.ts'

describe('withoutHexPrefix', () => {
  it.each([
    ['0xabcd', 'abcd'],
    ['0XABCD', 'ABCD'],
    ['  abcd  ', 'abcd'],
    ['abcd', 'abcd'],
  ])('reads %j as %j', (text, expected) => {
    expect(withoutHexPrefix(text)).toBe(expected)
  })
})

describe('isDerHex', () => {
  it.each([
    ['302a300506032b6570032100', true],
    ['3030AbCd', true],
    ['abcd', false],
    ['30', false],
    ['30zz', false],
    ['', false],
  ])('says %j is DER hex: %s', (text, expected) => {
    expect(isDerHex(text)).toBe(expected)
  })
})
