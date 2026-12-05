import { describe, expect, it } from 'vitest'
import { errorMessage } from './errors.ts'

describe('errorMessage', () => {
  it('reads the message of an Error', () => {
    expect(errorMessage(new RangeError('out of range'))).toBe('out of range')
  })

  it.each([
    ['a string', 'plain text', 'plain text'],
    ['a number', 42, '42'],
    ['undefined', undefined, 'undefined'],
    ['an object without a message', { code: 7 }, '[object Object]'],
  ])('turns %s into text', (_name, thrown, expected) => {
    expect(errorMessage(thrown)).toBe(expected)
  })
})
