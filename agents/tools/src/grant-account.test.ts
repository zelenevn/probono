import { PrivateKey } from '@hiero-ledger/sdk'
import { describe, expect, it } from 'vitest'
import { grantKeyList, mirrorKeyOf } from '../test/support/grant-payments.ts'
import { json, notFound } from '../test/support/world.ts'
import { ToolsError } from './errors.ts'
import {
  assertGrantAccountKey,
  parsePolicyKeyHex,
  parsePolicyPublicKey,
  readAccountKey,
} from './grant-account.ts'

const policy = PrivateKey.generateED25519().publicKey
const lab = PrivateKey.generateED25519().publicKey
const refund = PrivateKey.generateED25519().publicKey
const grantKey = mirrorKeyOf(grantKeyList({ policy, lab, refund }))

function replying(reply: () => Response | Promise<Response>) {
  return (async () => reply()) as typeof fetch
}

async function reasonOf(run: () => unknown): Promise<string> {
  try {
    await run()
  } catch (error) {
    if (error instanceof ToolsError) return error.reason
    throw error
  }
  throw new Error('expected a ToolsError')
}

const noWait = { sleep: async () => {}, attempts: 2 }

describe('readAccountKey', () => {
  it('returns the key the Mirror Node reports', async () => {
    const key = await readAccountKey('0.0.5005', { fetch: replying(() => json({ key: grantKey })) })
    expect(key).toEqual(grantKey)
  })

  it.each([
    ['an HTTP 500', () => json({ _status: {} }, 500)],
    ['a body that is not JSON', () => new Response('<html>')],
    ['an account without a key field', () => json({ account: '0.0.5005' })],
    ['a 404 that is not the Mirror Node not-found body', () => json({ error: 'gone' }, 404)],
  ])('answers mirror_error for %s', async (_name, reply) => {
    const options = { fetch: replying(reply), ...noWait }
    expect(await reasonOf(() => readAccountKey('0.0.5005', options))).toBe('mirror_error')
  })

  it('answers mirror_error when the Mirror Node cannot be reached', async () => {
    const failing = replying(() => {
      throw new TypeError('fetch failed')
    })
    expect(await reasonOf(() => readAccountKey('0.0.5005', { fetch: failing, ...noWait }))).toBe(
      'mirror_error',
    )
  })

  it('answers mirror_error when the account stays not found', async () => {
    const options = { fetch: replying(notFound), ...noWait }
    expect(await reasonOf(() => readAccountKey('0.0.5005', options))).toBe('mirror_error')
  })

  it('refuses an account ID that is not an account ID', async () => {
    expect(await reasonOf(() => readAccountKey('0.0.5005/../x'))).toBe('request_invalid')
  })
})

describe('parsePolicyKeyHex and parsePolicyPublicKey', () => {
  it('accepts a 0x prefix and upper case', () => {
    expect(parsePolicyKeyHex(`0x${policy.toStringRaw().toUpperCase()}`)).toBe(policy.toStringRaw())
  })

  it('reads 64 hex characters as an ED25519 key and 66 as a compressed ECDSA key', () => {
    const ecdsa = PrivateKey.generateECDSA().publicKey
    expect(parsePolicyPublicKey(policy.toStringRaw()).toStringRaw()).toBe(policy.toStringRaw())
    expect(parsePolicyPublicKey(ecdsa.toStringRaw()).toStringRaw()).toBe(ecdsa.toStringRaw())
  })

  it.each([undefined, '', 'abcd', `04${'ab'.repeat(32)}`])(
    'refuses %j as config_invalid',
    async (text) => {
      expect(await reasonOf(() => parsePolicyPublicKey(text))).toBe('config_invalid')
    },
  )
})

describe('assertGrantAccountKey', () => {
  it('compares the lab key without regard to case', () => {
    const keys = assertGrantAccountKey(
      grantKey,
      policy.toStringRaw(),
      lab.toStringRaw().toUpperCase(),
    )
    expect(keys.lab.hex).toBe(lab.toStringRaw())
  })
})
