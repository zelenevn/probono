import { PrivateKey } from '@hiero-ledger/sdk'
import { describe, expect, it } from 'vitest'
import { PAYER_ID } from '../test/support/fixtures.ts'
import { loadPayerAccount } from './account.ts'
import { ToolsError } from './errors.ts'

function mirrorSaying(body: unknown, status = 200) {
  const calls: string[] = []
  const fetchImpl = (async (input: string | URL | Request) => {
    calls.push(String(input))
    return new Response(JSON.stringify(body), { status })
  }) as typeof fetch
  return { fetchImpl, calls }
}

async function reasonOf(promise: Promise<unknown>): Promise<ToolsError> {
  try {
    await promise
  } catch (error) {
    if (error instanceof ToolsError) return error
    throw error
  }
  throw new Error('expected a ToolsError')
}

describe('loadPayerAccount', () => {
  it('reads a DER key without asking the Mirror Node', async () => {
    const key = PrivateKey.generateECDSA()
    const { fetchImpl, calls } = mirrorSaying({})
    const account = await loadPayerAccount(
      { AGENT_ACCOUNT_ID: PAYER_ID, AGENT_ACCOUNT_KEY: key.toStringDer() },
      { fetch: fetchImpl },
    )
    expect(account.accountId).toBe(PAYER_ID)
    expect(account.privateKey.publicKey.toStringDer()).toBe(key.publicKey.toStringDer())
    expect(calls).toHaveLength(0)
  })

  it.each([
    ['ECDSA_SECP256K1', () => PrivateKey.generateECDSA()],
    ['ED25519', () => PrivateKey.generateED25519()],
  ])('reads a raw %s key using the type on the Mirror Node', async (type, generate) => {
    const key = generate()
    const { fetchImpl, calls } = mirrorSaying({ key: { _type: type } })
    const account = await loadPayerAccount(
      { AGENT_ACCOUNT_ID: PAYER_ID, AGENT_ACCOUNT_KEY: `0x${key.toStringRaw()}` },
      { fetch: fetchImpl },
    )
    expect(account.privateKey.publicKey.toStringRaw()).toBe(key.publicKey.toStringRaw())
    expect(calls[0]).toContain(`/api/v1/accounts/${PAYER_ID}`)
  })

  it('reads a raw key that happens to start with 30 as raw hex', async () => {
    let key = PrivateKey.generateECDSA()
    while (!key.toStringRaw().startsWith('30')) key = PrivateKey.generateECDSA()
    const { fetchImpl, calls } = mirrorSaying({ key: { _type: 'ECDSA_SECP256K1' } })
    const account = await loadPayerAccount(
      { AGENT_ACCOUNT_ID: PAYER_ID, AGENT_ACCOUNT_KEY: key.toStringRaw() },
      { fetch: fetchImpl },
    )
    expect(account.privateKey.publicKey.toStringRaw()).toBe(key.publicKey.toStringRaw())
    expect(calls).toHaveLength(1)
  })

  it('refuses an account whose key type is neither', async () => {
    const { fetchImpl } = mirrorSaying({ key: { _type: 'ProtobufEncoded' } })
    const error = await reasonOf(
      loadPayerAccount(
        { AGENT_ACCOUNT_ID: PAYER_ID, AGENT_ACCOUNT_KEY: 'ab'.repeat(32) },
        { fetch: fetchImpl },
      ),
    )
    expect(error.reason).toBe('payer_invalid')
  })

  it('treats a failed key-type lookup as an error', async () => {
    const { fetchImpl } = mirrorSaying({}, 503)
    const error = await reasonOf(
      loadPayerAccount(
        { AGENT_ACCOUNT_ID: PAYER_ID, AGENT_ACCOUNT_KEY: 'ab'.repeat(32) },
        { fetch: fetchImpl },
      ),
    )
    expect(error.reason).toBe('mirror_error')
  })

  it.each([
    ['a missing account', { AGENT_ACCOUNT_KEY: '30aa' }],
    ['a placeholder account', { AGENT_ACCOUNT_ID: '0.0.xxxxx', AGENT_ACCOUNT_KEY: '30aa' }],
    ['a malformed account', { AGENT_ACCOUNT_ID: 'alice', AGENT_ACCOUNT_KEY: '30aa' }],
    ['a missing key', { AGENT_ACCOUNT_ID: PAYER_ID }],
  ])('refuses %s', async (_label, env) => {
    const error = await reasonOf(loadPayerAccount(env))
    expect(error.reason).toBe('payer_invalid')
  })

  it('never puts the key text in the error', async () => {
    const secret = '30deadbeefcafe'
    const error = await reasonOf(
      loadPayerAccount({ AGENT_ACCOUNT_ID: PAYER_ID, AGENT_ACCOUNT_KEY: secret }),
    )
    expect(error.reason).toBe('payer_invalid')
    expect(error.message).not.toContain(secret)
  })
})
