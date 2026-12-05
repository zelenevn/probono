import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PrivateKey } from '@hiero-ledger/sdk'
import { config, type GrantRequest } from '@probono/shared'
import { createEnsReader, EnsReadError, type EnsTextClient } from '@probono/shared/ens'
import { describe, expect, it } from 'vitest'
import { GRANT_ACCOUNT, grantKeyList, mirrorKeyOf } from '../test/support/grant-payments.ts'
import { sampleQuote } from '../test/support/quotes.ts'
import { json } from '../test/support/world.ts'
import { ensNameResolver } from './ens-names.ts'
import { ToolsError } from './errors.ts'
import { payableProvider } from './grant-call.ts'
import { type NameResolver, nameResolverFrom } from './names.ts'
import { verifyRequest } from './verify-request.ts'

const BLOCK = 12_270_469
const LAB = 'lab-a.labs.probono.eth'
const LAB_ACCOUNT = '0.0.4004'
const OPEN_MODELS = 'open-models.providers.probono.eth'
const WITH_ENDPOINT = 'served.providers.probono.eth'
const FTP_ENDPOINT = 'ftp-node.providers.probono.eth'
const RETIRED_NODE = 'retired-node.providers.probono.eth'
const PAUSED_NODE = 'paused-node.providers.probono.eth'
const ACCOUNTLESS = 'accountless.providers.probono.eth'
const MISSING = 'nobody-here.providers.probono.eth'
const ENDPOINT = 'https://served.example/v1/inference'

type Records = Record<string, Record<string, string>>

const records: Records = {
  [LAB]: { 'hedera.account': LAB_ACCOUNT },
  [OPEN_MODELS]: { 'hedera.account': '0.0.11718303', status: 'active' },
  [WITH_ENDPOINT]: {
    'hedera.account': '0.0.11718303',
    status: 'active',
    'agent-endpoint[openai]': ENDPOINT,
  },
  [FTP_ENDPOINT]: {
    'hedera.account': '0.0.11718303',
    status: 'active',
    'agent-endpoint[http]': 'ftp://served.example/',
  },
  [RETIRED_NODE]: { 'hedera.account': '0.0.11718303', status: 'delisted' },
  [PAUSED_NODE]: { 'hedera.account': '0.0.11718303', status: 'paused' },
  [ACCOUNTLESS]: { status: 'active' },
}

function client(source: Records = records): EnsTextClient & { reads: string[] } {
  const reads: string[] = []
  return {
    reads,
    getBlockNumber: async () => BigInt(BLOCK),
    getEnsText: async ({ name, key }) => {
      reads.push(name)
      return source[name]?.[key] ?? null
    },
  }
}

const failing: EnsTextClient = {
  getBlockNumber: async () => {
    throw new Error('connect ECONNREFUSED 127.0.0.1:1')
  },
  getEnsText: async () => {
    throw new Error('connect ECONNREFUSED 127.0.0.1:1')
  },
}

const resolver = (source?: Records): NameResolver =>
  ensNameResolver(createEnsReader({ client: client(source) }))

async function caught(promise: Promise<unknown>): Promise<ToolsError> {
  const error = await promise.catch((thrown: unknown) => thrown)
  if (error instanceof ToolsError) return error
  throw new Error(`expected a ToolsError, got ${String(error)}`)
}

function thrownBy(run: () => unknown): ToolsError {
  try {
    run()
  } catch (error) {
    if (error instanceof ToolsError) return error
    throw error
  }
  throw new Error('expected a ToolsError, nothing was thrown')
}

describe('ensNameResolver', () => {
  it('resolves an active provider to its account, status and block', async () => {
    expect(await resolver()(OPEN_MODELS, 'providers')).toEqual({
      account: '0.0.11718303',
      status: 'active',
      block: BLOCK,
    })
  })

  it('takes the endpoint from the agent-endpoint record', async () => {
    expect(await resolver()(WITH_ENDPOINT, 'providers')).toMatchObject({ endpoint: ENDPOINT })
  })

  it('ignores an endpoint record that is not an http(s) URL', async () => {
    expect(await resolver()(FTP_ENDPOINT, 'providers')).not.toHaveProperty('endpoint')
  })

  it('reports a delisted provider as delisted', async () => {
    expect(await resolver()(RETIRED_NODE, 'providers')).toMatchObject({ status: 'delisted' })
  })

  it('reads a status other than exactly active or delisted as unknown', async () => {
    expect(await resolver()(PAUSED_NODE, 'providers')).toMatchObject({ status: 'unknown' })
  })

  it('answers null for a name with no hedera.account record', async () => {
    expect(await resolver()(ACCOUNTLESS, 'providers')).toBeNull()
  })

  it('answers null for a name that does not exist', async () => {
    expect(await resolver()(MISSING, 'providers')).toBeNull()
  })

  it('answers null for a name in another namespace, without reading it', async () => {
    const reader = client()
    const resolve = ensNameResolver(createEnsReader({ client: reader }))
    expect(await resolve(OPEN_MODELS, 'labs')).toBeNull()
    expect(await resolve(LAB, 'providers')).toBeNull()
    expect(await resolve('node-1.probono.eth', 'providers')).toBeNull()
    expect(reader.reads).toEqual([])
  })

  it('turns a failed read into resolver_failed, keeping the cause', async () => {
    const resolve = ensNameResolver(createEnsReader({ client: failing }))
    const error = await caught(resolve(OPEN_MODELS, 'providers'))
    expect(error.reason).toBe('resolver_failed')
    expect(error.detail).toContain('ECONNREFUSED')
    expect(error.cause).toBeInstanceOf(EnsReadError)
  })
})

describe('calling a provider by name', () => {
  it('takes the endpoint and account from ENS', async () => {
    expect(await payableProvider(WITH_ENDPOINT, resolver())).toEqual({
      account: '0.0.11718303',
      endpoint: ENDPOINT,
    })
  })

  it('refuses a provider with no endpoint record, and says so', async () => {
    const error = await caught(payableProvider(OPEN_MODELS, resolver()))
    expect(error.reason).toBe('name_unresolved')
    expect(error.detail).toContain('no endpoint record')
    expect(error.detail).toContain('cannot be called by name')
  })

  it('refuses a delisted provider', async () => {
    expect((await caught(payableProvider(RETIRED_NODE, resolver()))).reason).toBe(
      'provider_not_active',
    )
  })

  it('refuses a name outside the providers namespace', async () => {
    expect((await caught(payableProvider(LAB, resolver()))).reason).toBe('name_unresolved')
  })
})

describe('verifying a request against ENS', () => {
  const policy = PrivateKey.generateED25519().publicKey
  const accountKey = mirrorKeyOf(
    grantKeyList({
      policy,
      lab: PrivateKey.generateED25519().publicKey,
      refund: PrivateKey.generateED25519().publicKey,
    }),
  )

  function grantRequest(overrides: Partial<GrantRequest> = {}): GrantRequest {
    return {
      v: 1,
      type: 'grant.request',
      grantId: 'grant-ens-verify-01',
      lab: LAB,
      title: 'ENS verification',
      specUri: 'https://example.org/spec.md',
      specHash: 'a1'.repeat(32),
      plan: [{ provider: WITH_ENDPOINT, model: 'llama', calls: 4, unitPrice: '2500' }],
      budget: '10000',
      fundBy: 1_796_400_000,
      spendBy: 1_797_000_000,
      account: GRANT_ACCOUNT,
      ...overrides,
    }
  }

  function verify(request: GrantRequest, resolve: NameResolver, payer = LAB_ACCOUNT) {
    return verifyRequest(
      { sequenceNumber: 7, payer, request },
      {
        resolve,
        quote: async () => sampleQuote({ amount: 2_500n, payTo: '0.0.11718303' }),
        fetch: (async () => json({ key: accountKey })) as typeof fetch,
        policyKeyHex: policy.toStringRaw(),
        mandate: { maxPerGrant: 50_000n, maxSharePercent: 100, totalBudget: 120_000n },
        donations: [],
        now: () => 1_796_000_000_000,
      },
    )
  }

  it('passes when the lab resolves under labs to the payer and every provider is active', async () => {
    const result = await verify(grantRequest(), resolver())
    expect(result.checks.labName).toEqual({
      ok: true,
      reason: `${LAB} resolves to ${LAB_ACCOUNT}, which paid for the message (Sepolia block ${BLOCK})`,
    })
    expect(result.checks.providers.ok).toBe(true)
    expect(result.passed).toBe(true)
  })

  it('fails the lab check when another account paid for the message', async () => {
    const result = await verify(grantRequest(), resolver(), '0.0.9999')
    expect(result.checks.labName.ok).toBe(false)
    expect(result.checks.labName.reason).toContain('0.0.9999 paid for the message')
  })

  it('fails the lab check for a lab name outside the labs namespace', async () => {
    const result = await verify(grantRequest({ lab: OPEN_MODELS }), resolver(), '0.0.11718303')
    expect(result.checks.labName).toEqual({
      ok: false,
      reason: `${OPEN_MODELS} does not resolve under labs.probono.eth`,
    })
  })

  it.each([
    [RETIRED_NODE, `${RETIRED_NODE} has status delisted`],
    [PAUSED_NODE, `${PAUSED_NODE} has status unknown`],
    [ACCOUNTLESS, `${ACCOUNTLESS} does not resolve under providers.probono.eth`],
    [MISSING, `${MISSING} does not resolve under providers.probono.eth`],
    [LAB, `${LAB} does not resolve under providers.probono.eth`],
  ])('fails the providers check for %s', async (provider, reason) => {
    const request = grantRequest({
      plan: [{ provider, model: 'llama', calls: 4, unitPrice: '2500' }],
    })
    const result = await verify(request, resolver())
    expect(result.checks.providers).toEqual({ ok: false, reason })
  })

  it('raises an error instead of failing a check when ENS cannot be read', async () => {
    const error = await caught(
      verify(grantRequest(), ensNameResolver(createEnsReader({ client: failing }))),
    )
    expect(error.reason).toBe('resolver_failed')
  })
})

describe('nameResolverFrom', () => {
  const scratch = { REQUEST_FEED_TOPIC_ID: '0.0.9001', RECEIPT_LOG_TOPIC_ID: '0.0.9002' }

  async function standInFile(): Promise<string> {
    const path = join(await mkdtemp(join(tmpdir(), 'probono-ens-names-')), 'names.json')
    await writeFile(
      path,
      JSON.stringify({
        providers: { 'provider.local.probono.eth': { account: '0.0.5', status: 'active' } },
      }),
    )
    return path
  }

  it('reads ENS by default, through the configured RPC only', async () => {
    const resolve = nameResolverFrom({ SEPOLIA_RPC_URL: 'http://127.0.0.1:1' })
    expect((await caught(resolve(OPEN_MODELS, 'providers'))).reason).toBe('resolver_failed')
  })

  it('reads the stand-in file when it is chosen on scratch topics', async () => {
    const resolve = nameResolverFrom({
      ...scratch,
      PROBONO_NAME_SOURCE: 'file',
      PROBONO_NAME_DIRECTORY: await standInFile(),
    })
    expect(await resolve('provider.local.probono.eth', 'providers')).toEqual({
      account: '0.0.5',
      status: 'active',
    })
  })

  it.each([
    ['an unknown source', { PROBONO_NAME_SOURCE: 'dns' }],
    ['the file source without a directory', { ...scratch, PROBONO_NAME_SOURCE: 'file' }],
    [
      'a directory without choosing the file source',
      { ...scratch, PROBONO_NAME_DIRECTORY: '/tmp/names.json' },
    ],
    [
      'the file source on the shared topics',
      { PROBONO_NAME_SOURCE: 'file', PROBONO_NAME_DIRECTORY: '/tmp/names.json' },
    ],
    [
      'the file source with the shared receipt log',
      {
        ...scratch,
        RECEIPT_LOG_TOPIC_ID: config.topics.receipts.id,
        PROBONO_NAME_SOURCE: 'file',
        PROBONO_NAME_DIRECTORY: '/tmp/names.json',
      },
    ],
    [
      'the file source with the shared topics swapped',
      {
        REQUEST_FEED_TOPIC_ID: config.topics.receipts.id,
        RECEIPT_LOG_TOPIC_ID: config.topics.requests.id,
        PROBONO_NAME_SOURCE: 'file',
        PROBONO_NAME_DIRECTORY: '/tmp/names.json',
      },
    ],
  ])('refuses %s with config_invalid', (_case, env) => {
    expect(thrownBy(() => nameResolverFrom(env)).reason).toBe('config_invalid')
  })

  it('refuses an RPC address that is not an http(s) URL, without echoing it', () => {
    const error = thrownBy(() => nameResolverFrom({ SEPOLIA_RPC_URL: 'ftp://rpc/secret-key' }))
    expect(error.reason).toBe('config_invalid')
    expect(error.detail).not.toContain('secret-key')
  })
})
