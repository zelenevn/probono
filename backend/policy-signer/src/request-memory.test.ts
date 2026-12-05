import { describe, expect, it } from 'vitest'
import { PaymentRequestError } from './payment-request.ts'
import { RequestMemory } from './request-memory.ts'

const keepNoLonger = () => 0

describe('RequestMemory', () => {
  it('recalls nothing for a key it has not seen', () => {
    expect(new RequestMemory<string>().recall('a', '{}', 100)).toBeNull()
  })

  it('recalls the same answer for the same key and body', () => {
    const memory = new RequestMemory<string>()
    const answer = Promise.resolve('first')
    memory.remember('a', '{"x":1}', answer, 160, keepNoLonger)
    expect(memory.recall('a', '{"x":1}', 100)).toBe(answer)
  })

  it('refuses the same key with another body', () => {
    const memory = new RequestMemory<string>()
    memory.remember('a', '{"x":1}', Promise.resolve('first'), 160, keepNoLonger)
    const recall = () => memory.recall('a', '{"x":2}', 100)
    expect(recall).toThrow(PaymentRequestError)
    expect(recall).toThrow(expect.objectContaining({ code: 'request_id_reused' }))
  })

  it('keeps an answer until keepUntil and forgets it after', () => {
    const memory = new RequestMemory<string>()
    memory.remember('a', '{}', Promise.resolve('first'), 160, keepNoLonger)
    expect(memory.recall('a', '{}', 160)).not.toBeNull()
    expect(memory.recall('a', '{}', 161)).toBeNull()
  })

  it('keeps a settled answer for as long as it asks', async () => {
    const memory = new RequestMemory<string>()
    const answer = Promise.resolve('approved')
    memory.remember('a', '{}', answer, 160, () => 300)
    await answer
    expect(memory.recall('a', '{}', 300)).toBe(answer)
    expect(memory.recall('a', '{}', 301)).toBeNull()
  })

  it('never shortens the time an answer is kept', async () => {
    const memory = new RequestMemory<string>()
    const answer = Promise.resolve('refused')
    memory.remember('a', '{}', answer, 160, () => 50)
    await answer
    expect(memory.recall('a', '{}', 160)).toBe(answer)
  })

  it('forgets an answer that failed, so the request can be sent again', async () => {
    const memory = new RequestMemory<string>()
    const answer = Promise.reject(new Error('publish failed'))
    memory.remember('a', '{}', answer, 160, keepNoLonger)
    await answer.catch(() => undefined)
    expect(memory.recall('a', '{}', 100)).toBeNull()
  })
})
