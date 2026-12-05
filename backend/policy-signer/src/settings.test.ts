import { resolve } from 'node:path'
import { PrivateKey } from '@hiero-ledger/sdk'
import { config } from '@probono/shared'
import { describe, expect, it } from 'vitest'
import { loadOperator, loadSettings, SettingsError } from './settings.ts'

const operatorKey = PrivateKey.generateECDSA()
const policyKey = PrivateKey.generateED25519()
const refundKey = PrivateKey.generateED25519()

const env = {
  HEDERA_OPERATOR_ID: '0.0.11700642',
  HEDERA_OPERATOR_KEY: operatorKey.toStringDer(),
  POLICY_KEY: policyKey.toStringDer(),
  REFUND_KEY: refundKey.toStringDer(),
  POLICY_SIGNER_TOKEN: 'signer-token-0123456789abcdef0123456789',
  POLICY_SIGNER_DB_URL: 'postgres://signer:db-secret-password@db.internal:5432/signer',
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
    expect(settings.maxOpenGrants).toBe(50)
    expect(settings.maxOpenGrantsPerLab).toBe(3)
    expect(settings.maxGrantsPerLabPerDay).toBe(10)
    expect(settings.grantsToken).toBe(env.POLICY_SIGNER_TOKEN)
    expect(settings.registryPath).toBe(resolve(import.meta.dirname, '..', '.data', 'grants.json'))
    expect(settings.facilitatorFeePayer).toBe(config.facilitator.feePayer)
    expect(settings.usdcTokenId).toBe(config.usdc.tokenId)
    expect(settings.requestTopicId).toBe(config.topics.requests.id)
    expect(settings.receiptTopicId).toBe(config.topics.receipts.id)
    expect(settings.names).toEqual({ source: 'ens', rpcUrl: null })
  })

  it('reads the database URL', async () => {
    const settings = await loadSettings(env)
    expect(settings.databaseUrl).toBe(env.POLICY_SIGNER_DB_URL)
  })

  it('refuses to start without the database URL, naming the setting', async () => {
    const { POLICY_SIGNER_DB_URL: _unset, ...withoutDatabase } = env
    await expect(loadSettings(withoutDatabase)).rejects.toThrow(/POLICY_SIGNER_DB_URL/)
  })

  it.each([
    ['not a URL', 'db-secret-password'],
    ['another scheme', 'mysql://signer:db-secret-password@db.internal/signer'],
  ])('refuses a database URL that is %s, without repeating it', async (_name, value) => {
    const failure = loadSettings({ ...env, POLICY_SIGNER_DB_URL: value })
    await expect(failure).rejects.toThrow(/POLICY_SIGNER_DB_URL/)
    await expect(failure).rejects.not.toThrow(/db-secret-password/)
  })

  it('runs the closing job every 30 seconds, starting 136 seconds after startup', async () => {
    const settings = await loadSettings(env)
    expect(settings.closingIntervalSeconds).toBe(30)
    expect(settings.closingStartupDelaySeconds).toBe(136)
  })

  it('accepts a closing interval of up to one hour', async () => {
    const settings = await loadSettings({ ...env, CLOSING_INTERVAL_SECONDS: '3600' })
    expect(settings.closingIntervalSeconds).toBe(3600)
  })

  it('reads the closing interval and startup delay', async () => {
    const settings = await loadSettings({
      ...env,
      CLOSING_INTERVAL_SECONDS: '5',
      CLOSING_STARTUP_DELAY_SECONDS: '200',
    })
    expect(settings.closingIntervalSeconds).toBe(5)
    expect(settings.closingStartupDelaySeconds).toBe(200)
  })

  it.each([
    ['CLOSING_INTERVAL_SECONDS', '0'],
    ['CLOSING_INTERVAL_SECONDS', '1.5'],
    ['CLOSING_INTERVAL_SECONDS', 'often'],
    ['CLOSING_INTERVAL_SECONDS', '3601'],
    ['CLOSING_STARTUP_DELAY_SECONDS', '135'],
    ['CLOSING_STARTUP_DELAY_SECONDS', '-1'],
  ])('refuses %s=%s', async (name, value) => {
    await expect(loadSettings({ ...env, [name]: value })).rejects.toThrow(SettingsError)
  })

  it('has no per-call cap when PER_CALL_CAP_USDC is unset', async () => {
    expect((await loadSettings(env)).perCallCap).toBeNull()
  })

  it.each([
    ['1.00', 1_000_000n],
    ['0.5', 500_000n],
    ['2', 2_000_000n],
    ['0.000001', 1n],
  ])('reads PER_CALL_CAP_USDC %s as %s units of USDC', async (text, units) => {
    expect((await loadSettings({ ...env, PER_CALL_CAP_USDC: text })).perCallCap).toBe(units)
  })

  describe('the name source', () => {
    const scratch = { REQUEST_FEED_TOPIC_ID: '0.0.9001', RECEIPT_LOG_TOPIC_ID: '0.0.9002' }
    const standIn = {
      ...scratch,
      PROBONO_NAME_SOURCE: 'file',
      PROVIDER_DIRECTORY_PATH: '/tmp/providers.json',
    }

    it('reads names from ENS through the configured Sepolia RPC', async () => {
      const settings = await loadSettings({
        ...env,
        SEPOLIA_RPC_URL: 'https://eth-sepolia.g.alchemy.com/v2/key',
      })
      expect(settings.names).toEqual({
        source: 'ens',
        rpcUrl: 'https://eth-sepolia.g.alchemy.com/v2/key',
      })
    })

    it('accepts ens named explicitly', async () => {
      const settings = await loadSettings({ ...env, PROBONO_NAME_SOURCE: 'ens' })
      expect(settings.names).toEqual({ source: 'ens', rpcUrl: null })
    })

    it('reads the stand-in directory when it is chosen and both topics are scratch topics', async () => {
      const settings = await loadSettings({ ...env, ...standIn })
      expect(settings.names).toEqual({ source: 'file', path: '/tmp/providers.json' })
    })

    it('refuses an RPC address that is not an http(s) URL, without echoing it', async () => {
      const error = await loadSettings({ ...env, SEPOLIA_RPC_URL: 'ftp://rpc/secret-key' }).catch(
        (caught: unknown) => caught,
      )
      expect(error).toBeInstanceOf(SettingsError)
      expect((error as Error).message).not.toContain('secret-key')
    })

    const sharedOnly = /scratch topics only, but \S+ is a shared topic/
    const bothShared = /scratch topics only, but \S+ and \S+ are shared topics/

    it.each([
      ['an unknown source', { PROBONO_NAME_SOURCE: 'dns' }, /must be ens or file, got dns/],
      [
        'the file source without a directory',
        { ...scratch, PROBONO_NAME_SOURCE: 'file' },
        /PROBONO_NAME_SOURCE=file needs PROVIDER_DIRECTORY_PATH/,
      ],
      [
        'a directory without choosing the file source',
        { ...scratch, PROVIDER_DIRECTORY_PATH: '/tmp/providers.json' },
        /PROVIDER_DIRECTORY_PATH is set but names are read from ENS/,
      ],
      [
        'the file source on the shared topics',
        { PROBONO_NAME_SOURCE: 'file', PROVIDER_DIRECTORY_PATH: '/tmp/providers.json' },
        bothShared,
      ],
      [
        'the file source with the shared receipt log',
        { ...standIn, RECEIPT_LOG_TOPIC_ID: config.topics.receipts.id },
        sharedOnly,
      ],
      [
        'the file source with the shared request feed',
        { ...standIn, REQUEST_FEED_TOPIC_ID: config.topics.requests.id },
        sharedOnly,
      ],
      [
        'the file source with a blank request feed, which means the shared one',
        { ...standIn, REQUEST_FEED_TOPIC_ID: '  ' },
        sharedOnly,
      ],
      [
        'the file source with the shared topics swapped',
        {
          ...standIn,
          REQUEST_FEED_TOPIC_ID: config.topics.receipts.id,
          RECEIPT_LOG_TOPIC_ID: config.topics.requests.id,
        },
        bothShared,
      ],
    ])('refuses to start with %s', async (_case, extra, reason) => {
      const error = await loadSettings({ ...env, ...extra }).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(SettingsError)
      expect((error as Error).message).toMatch(reason)
    })
  })

  it('reads the port, the registry path and the limit from the environment', async () => {
    const settings = await loadSettings({
      ...env,
      POLICY_SIGNER_URL: 'http://127.0.0.1:9191',
      GRANT_REGISTRY_PATH: '/tmp/signer/grants.json',
      MAX_OPEN_GRANTS: '2',
      MAX_OPEN_GRANTS_PER_LAB: '1',
      MAX_GRANTS_PER_LAB_PER_DAY: '4',
    })
    expect(settings).toMatchObject({
      maxGrantsPerLabPerDay: 4,
      maxOpenGrantsPerLab: 1,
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

  it('reads scratch topics from the environment in place of the shared ones', async () => {
    const settings = await loadSettings({
      ...env,
      REQUEST_FEED_TOPIC_ID: '0.0.9001',
      RECEIPT_LOG_TOPIC_ID: '0.0.9002',
    })
    expect(settings.requestTopicId).toBe('0.0.9001')
    expect(settings.receiptTopicId).toBe('0.0.9002')
  })

  it('takes each topic on its own: a request feed alone leaves the shared receipt log', async () => {
    const settings = await loadSettings({ ...env, REQUEST_FEED_TOPIC_ID: '0.0.9001' })
    expect(settings.requestTopicId).toBe('0.0.9001')
    expect(settings.receiptTopicId).toBe(config.topics.receipts.id)
  })

  it('treats a blank topic as unset', async () => {
    const settings = await loadSettings({ ...env, RECEIPT_LOG_TOPIC_ID: '   ' })
    expect(settings.receiptTopicId).toBe(config.topics.receipts.id)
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
    [
      'a request feed that is not a topic ID',
      { REQUEST_FEED_TOPIC_ID: 'feed' },
      /REQUEST_FEED_TOPIC_ID/,
    ],
    [
      'a receipt log with leading zeros',
      { RECEIPT_LOG_TOPIC_ID: '0.0.01' },
      /RECEIPT_LOG_TOPIC_ID/,
    ],
    ['a missing operator', { HEDERA_OPERATOR_ID: '0.0.xxxxx' }, /HEDERA_OPERATOR_ID/],
    ['a missing policy key', { POLICY_KEY: '' }, /POLICY_KEY/],
    ['a missing refund key', { REFUND_KEY: undefined }, /REFUND_KEY/],
    ['the same policy and refund key', { REFUND_KEY: policyKey.toStringDer() }, /differ/],
    ['a policy key that is not DER', { POLICY_KEY: policyKey.toStringRaw() }, /POLICY_KEY/],
    ['a missing signer token', { POLICY_SIGNER_TOKEN: '' }, /POLICY_SIGNER_TOKEN/],
    [
      'a signer token shorter than 32 characters',
      { POLICY_SIGNER_TOKEN: 'short' },
      /POLICY_SIGNER_TOKEN/,
    ],
    ['a limit that is not a positive integer', { MAX_OPEN_GRANTS: '0' }, /MAX_OPEN_GRANTS/],
    [
      'a per-lab limit that is not a positive integer',
      { MAX_OPEN_GRANTS_PER_LAB: '-1' },
      /MAX_OPEN_GRANTS_PER_LAB/,
    ],
    [
      'a daily limit that is not a positive integer',
      { MAX_GRANTS_PER_LAB_PER_DAY: '0' },
      /MAX_GRANTS_PER_LAB_PER_DAY/,
    ],
    ['a cap with more than six decimals', { PER_CALL_CAP_USDC: '0.0000001' }, /PER_CALL_CAP_USDC/],
    ['a cap that is not a number', { PER_CALL_CAP_USDC: 'one' }, /PER_CALL_CAP_USDC/],
    ['a zero cap', { PER_CALL_CAP_USDC: '0.00' }, /PER_CALL_CAP_USDC/],
    ['a negative cap', { PER_CALL_CAP_USDC: '-1' }, /PER_CALL_CAP_USDC/],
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

  it('never puts the signer token into an error message', async () => {
    const error = await loadSettings({ ...env, POLICY_SIGNER_TOKEN: 'too-short-token' }).catch(
      (caught) => caught,
    )
    expect(String(error.message)).not.toContain('too-short-token')
  })
})

describe('loadOperator', () => {
  it('reads only the operator, without the policy key, refund key or token', async () => {
    const operator = await loadOperator({
      HEDERA_OPERATOR_ID: env.HEDERA_OPERATOR_ID,
      HEDERA_OPERATOR_KEY: env.HEDERA_OPERATOR_KEY,
    })
    expect(operator.operatorAccountId).toBe('0.0.11700642')
    expect(operator.operatorKey.toStringRaw()).toBe(operatorKey.toStringRaw())
  })

  it('refuses another network', async () => {
    await expect(loadOperator({ ...env, HEDERA_NETWORK: 'mainnet' })).rejects.toThrow(
      /HEDERA_NETWORK/,
    )
  })
})
