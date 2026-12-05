import { describe, expect, it } from 'vitest'
import { policyKeySource } from './policy-key.ts'

function answering(answers: Array<() => Response>) {
  const seen: string[] = []
  const fetchStub = (async (url: string | URL) => {
    seen.push(String(url))
    const next = answers.shift()
    if (!next) throw new Error('offline')
    return next()
  }) as typeof fetch
  return { fetchStub, seen }
}

const keyAnswer = (key: string) => () =>
  new Response(JSON.stringify({ type: 'ED25519', key }), { status: 200 })

describe('policyKeySource', () => {
  it('reads the key from the signer and keeps it until it is stale', async () => {
    let now = 0
    const { fetchStub, seen } = answering([keyAnswer('aa'.repeat(32)), keyAnswer('bb'.repeat(32))])
    const current = policyKeySource({
      signerUrl: 'http://signer:8081/',
      fetch: fetchStub,
      refreshMs: 60_000,
      now: () => now,
    })
    await expect(current()).resolves.toBe('aa'.repeat(32))
    now = 59_000
    await expect(current()).resolves.toBe('aa'.repeat(32))
    now = 61_000
    await expect(current()).resolves.toBe('bb'.repeat(32))
    expect(seen).toEqual(['http://signer:8081/policy-key', 'http://signer:8081/policy-key'])
  })

  it('answers null when the signer cannot be reached or answers badly', async () => {
    let now = 0
    const { fetchStub } = answering([
      () => new Response('nope', { status: 500 }),
      () => new Response(JSON.stringify({ key: 'not hex' }), { status: 200 }),
    ])
    const current = policyKeySource({
      signerUrl: 'http://signer:8081',
      fetch: fetchStub,
      refreshMs: 1,
      now: () => now,
    })
    await expect(current()).resolves.toBeNull()
    now = 10
    await expect(current()).resolves.toBeNull()
    now = 20
    await expect(current()).resolves.toBeNull()
  })
})
