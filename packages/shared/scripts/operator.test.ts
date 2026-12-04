import { describe, expect, it } from 'vitest'
import { parseKey } from './operator.ts'

const ACCOUNT = '0.0.11700642'
const RAW_KEY = 'a1'.repeat(32)

function accountFetch(body: unknown) {
  const signals: (AbortSignal | null | undefined)[] = []
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
    signals.push(init?.signal)
    return new Response(JSON.stringify(body))
  }) as typeof fetch
  return { fetchImpl, signals }
}

describe('parseKey', () => {
  it('reads an ED25519 key when the account says ED25519', async () => {
    const { fetchImpl } = accountFetch({ key: { _type: 'ED25519', key: 'x' } })
    const key = await parseKey(ACCOUNT, RAW_KEY, fetchImpl)
    expect(key.type).toBe('ED25519')
  })

  it('reads an ECDSA key when the account says ECDSA_SECP256K1', async () => {
    const { fetchImpl } = accountFetch({ key: { _type: 'ECDSA_SECP256K1', key: 'x' } })
    const key = await parseKey(ACCOUNT, RAW_KEY, fetchImpl)
    expect(key.type).toBe('secp256k1')
  })

  it.each([
    ['an unknown key type', { key: { _type: 'ProtobufEncoded', key: 'x' } }],
    ['a key without a type', { key: { key: 'x' } }],
    ['a null key', { key: null }],
    ['no key at all', {}],
  ])('refuses %s instead of assuming ED25519', async (_label, body) => {
    await expect(parseKey(ACCOUNT, RAW_KEY, accountFetch(body).fetchImpl)).rejects.toThrow(
      /key type/,
    )
  })

  it('never puts the key in the error', async () => {
    const error = await parseKey(ACCOUNT, RAW_KEY, accountFetch({}).fetchImpl).catch(String)
    expect(error).not.toContain(RAW_KEY)
  })

  it('looks the account up with a timeout', async () => {
    const { fetchImpl, signals } = accountFetch({ key: { _type: 'ED25519', key: 'x' } })
    await parseKey(ACCOUNT, RAW_KEY, fetchImpl)
    expect(signals[0]).toBeInstanceOf(AbortSignal)
  })
})
