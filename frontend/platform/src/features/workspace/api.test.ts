import { describe, expect, it } from 'vitest'
import { callHistory } from './api'

const failed = {
  callId: 'call-9b50631527a52043',
  providerName: 'gateway.providers.probono.eth',
  model: 'claude-haiku-5-5',
  prompt: 'go',
  answer: null,
  amount: '0',
  transactionId: '0.0.7162784-1796508455-033852950',
  outcome: 'payment_failed',
  receipt: { status: 'unchecked', sequenceNumber: null, mismatches: [] },
  createdAt: '2026-12-05T22:07:37.456Z',
}

const answered = {
  callId: 'call-9b25318e1becff47',
  providerName: 'gateway.providers.probono.eth',
  model: 'claude-haiku-5-5',
  prompt: 'go',
  answer: 'Hello!',
  amount: '50000',
  transactionId: '0.0.7162784-1796509544-473525701',
  outcome: 'answered',
  receipt: { status: 'missing', sequenceNumber: null, mismatches: [] },
  createdAt: '2026-12-05T22:25:49.757Z',
}

describe('callHistory', () => {
  it('reads a history that holds a call without an answer', () => {
    const parsed = callHistory.parse({
      grantId: 'grant-0d00bb7099fc8528',
      calls: [failed, answered],
    })
    expect(parsed).toHaveLength(2)
    expect(parsed[0]).toMatchObject({
      answer: null,
      outcome: 'payment_failed',
      receipt: 'unchecked',
    })
    expect(parsed[1]).toMatchObject({ answer: 'Hello!', outcome: 'answered', receipt: 'missing' })
  })

  it('reads an explicit pending receipt as pending', () => {
    const pending = {
      ...answered,
      receipt: { status: 'pending', sequenceNumber: null, mismatches: [] },
    }
    expect(callHistory.parse([pending])[0]?.receipt).toBe('pending')
    expect(callHistory.parse([{ ...answered, receipt: 'pending' }])[0]?.receipt).toBe('pending')
  })

  it('reads entries without an outcome', () => {
    const { outcome: _outcome, ...withoutOutcome } = answered
    expect(callHistory.parse([withoutOutcome])[0]?.outcome).toBeUndefined()
  })

  it('still refuses an answer that is neither text nor null', () => {
    expect(() => callHistory.parse([{ ...answered, answer: 42 }])).toThrow()
  })
})
