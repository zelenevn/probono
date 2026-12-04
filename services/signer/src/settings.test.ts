import { resolve } from 'node:path'
import { PrivateKey } from '@hiero-ledger/sdk'
import { config } from '@probono/shared'
import { describe, expect, it } from 'vitest'
import { loadSettings, SettingsError } from './settings.ts'

const operatorKey = PrivateKey.generateECDSA()
const policyKey = PrivateKey.generateED25519()
const refundKey = PrivateKey.generateED25519()

const env = {
  HEDERA_OPERATOR_ID: '0.0.11700642',
  HEDERA_OPERATOR_KEY: operatorKey.toStringDer(),
  POLICY_KEY: policyKey.toStringDer(),
  REFUND_KEY: refundKey.toStringDer(),
}

function mirrorKeyType(type: string) {
  return (async () =>
    new Response(
      JSON.stringify({
        account: '0.0.11700642',
        memo: '',
        key: { _type: type, key: 'ab' },
        created_timestamp: '1.000000000',
        deleted: false,
      }),
    )) as typeof fetch
}

describe('loadSettings', () => {
  it('reads the keys and applies the defaults', async () => {
    const settings = await loadSettings(env)
    expect(settings.operatorAccountId).toBe('0.0.11700642')
    expect(settings.operatorKey.toStringRaw()).toBe(operatorKey.toStringRaw())
    expect(settings.policyKey.publicKey.toStringRaw()).toBe(policyKey.publicKey.toStringRaw())
    expect(settings.refundKey.publicKey.toStringRaw()).toBe(refundKey.publicKey.toStringRaw())
    expect(settings.port).toBe(8081)
    expect(settings.host).toBe('localhost')
    expect(settings.maxOpenGrants).toBe(5)
    expect(settings.registryPath).toBe(resolve(import.meta.dirname, '..', '.data', 'grants.json'))
    expect(settings.facilitatorFeePayer).toBe(config.facilitator.feePayer)
    expect(settings.usdcTokenId).toBe(config.usdc.tokenId)
    expect(settings.requestTopicId).toBe(config.topics.requests.id)
  })

  it('reads the port, the registry path and the limit from the environment', async () => {
    const settings = await loadSettings({
      ...env,
      POLICY_SIGNER_URL: 'http://127.0.0.1:9191',
      GRANT_REGISTRY_PATH: '/tmp/signer/grants.json',
      MAX_OPEN_GRANTS: '2',
    })
    expect(settings).toMatchObject({
      host: '127.0.0.1',
      port: 9191,
      registryPath: '/tmp/signer/grants.json',
      maxOpenGrants: 2,
    })
  })

  it('treats the .env.example placeholders as unset', async () => {
    const settings = await loadSettings({
      ...env,
      HEDERA_USDC_TOKEN_ID: '0.0.xxxxx',
      REQUEST_FEED_TOPIC_ID: '0.0.xxxxx',
    })
    expect(settings.usdcTokenId).toBe(config.usdc.tokenId)
  })

  it('reads a raw hex operator key with the key type the Mirror Node reports', async () => {
    const raw = PrivateKey.generateED25519()
    const settings = await loadSettings(
      { ...env, HEDERA_OPERATOR_KEY: raw.toStringRaw() },
      { fetch: mirrorKeyType('ED25519') },
    )
    expect(settings.operatorKey.toStringRaw()).toBe(raw.toStringRaw())
  })

  it.each([
    ['another network', { HEDERA_NETWORK: 'mainnet' }, /HEDERA_NETWORK/],
    [
      'another Mirror Node',
      { HEDERA_MIRROR_URL: 'https://mainnet.mirrornode.hedera.com' },
      /HEDERA_MIRROR_URL/,
    ],
    ['another USDC token', { HEDERA_USDC_TOKEN_ID: '0.0.456858' }, /HEDERA_USDC_TOKEN_ID/],
    ['another request feed', { REQUEST_FEED_TOPIC_ID: '0.0.1' }, /REQUEST_FEED_TOPIC_ID/],
    ['a missing operator', { HEDERA_OPERATOR_ID: '0.0.xxxxx' }, /HEDERA_OPERATOR_ID/],
    ['a missing policy key', { POLICY_KEY: '' }, /POLICY_KEY/],
    ['a missing refund key', { REFUND_KEY: undefined }, /REFUND_KEY/],
    ['the same policy and refund key', { REFUND_KEY: policyKey.toStringDer() }, /differ/],
    ['a policy key that is not DER', { POLICY_KEY: policyKey.toStringRaw() }, /POLICY_KEY/],
    ['a limit that is not a positive integer', { MAX_OPEN_GRANTS: '0' }, /MAX_OPEN_GRANTS/],
    ['a signer URL without a usable port', { POLICY_SIGNER_URL: 'not a url' }, /POLICY_SIGNER_URL/],
  ])('refuses %s', async (_name, overrides, message) => {
    await expect(loadSettings({ ...env, ...overrides })).rejects.toThrow(message)
    await expect(loadSettings({ ...env, ...overrides })).rejects.toBeInstanceOf(SettingsError)
  })

  it('refuses a raw operator key whose type the Mirror Node does not report as a single key', async () => {
    await expect(
      loadSettings(
        { ...env, HEDERA_OPERATOR_KEY: PrivateKey.generateED25519().toStringRaw() },
        { fetch: mirrorKeyType('ProtobufEncoded') },
      ),
    ).rejects.toThrow(/key type/)
  })

  it('never puts a key into an error message', async () => {
    const secret = policyKey.toStringRaw()
    const error = await loadSettings({ ...env, POLICY_KEY: secret }).catch((caught) => caught)
    expect(String(error.message)).not.toContain(secret)
  })
})
