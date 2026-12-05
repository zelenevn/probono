import { describe, expect, it } from 'vitest'
import { answerOf, fieldOf } from './cli-output.ts'

const callOutput = [
  'Seven is a prime number.',
  'It has no divisors but 1 and itself.',
  '',
  'paid        0.001 USDC to 0.0.13',
  'transaction 0.0.7162784-1796402565-237310203',
  'hashscan    https://hashscan.io/testnet/transaction/0.0.7162784-1796402565-237310203',
  'record      /tmp/records/0.0.7162784-1796402565-237310203.json',
  '',
].join('\n')

describe('fieldOf', () => {
  it('reads a labelled line of the CLI', () => {
    expect(fieldOf(callOutput, 'transaction')).toBe('0.0.7162784-1796402565-237310203')
    expect(fieldOf(callOutput, 'paid')).toBe('0.001 USDC to 0.0.13')
  })

  it('takes the last line with the label, after any answer text', () => {
    const output = 'transaction is a word the model said\n\ntransaction 0.0.1-1-1\n'
    expect(fieldOf(output, 'transaction')).toBe('0.0.1-1-1')
  })

  it('refuses output without the label, quoting the label', () => {
    expect(() => fieldOf('nothing', 'grant')).toThrow(/grant/)
  })
})

describe('answerOf', () => {
  it('returns the answer text above the blank line before the summary', () => {
    expect(answerOf(callOutput, 'paid')).toBe(
      'Seven is a prime number.\nIt has no divisors but 1 and itself.',
    )
  })

  it('keeps blank lines inside the answer', () => {
    expect(answerOf('a\n\nb\n\npaid        1 USDC\n', 'paid')).toBe('a\n\nb')
  })

  it('refuses output without the summary', () => {
    expect(() => answerOf('a\n', 'paid')).toThrow(/paid/)
  })
})
