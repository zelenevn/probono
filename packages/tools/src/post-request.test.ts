import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { GrantRequest, InferenceRequest, Message } from '@probono/shared'
import { beforeEach, describe, expect, it } from 'vitest'
import { sampleQuote } from '../test/support/quotes.ts'
import { ToolsError } from './errors.ts'
import { assignGrantKey, createGrantKey } from './grant-keys.ts'
import type { NameResolver } from './names.ts'
import { type PostRequestDeps, type PostRequestInput, postRequest } from './post-request.ts'
import { PRICE_PROBE_MAX_TOKENS } from './price-probe.ts'

const GRANT_ID = 'grant-0011223344556677'
const GRANT_ACCOUNT = '0.0.5005'
const NODE_1 = 'node-1.probono.eth'
const NODE_2 = 'node-2.probono.eth'
const ENDPOINT_1 = 'http://node-1.test/v1/inference'
const ENDPOINT_2 = 'http://node-2.test/v1/inference'

type DirectoryEntry = {
  account: string
  endpoint?: string
  status?: 'active' | 'delisted' | 'unknown'
}

let keysDir: string
let posted: Message[]
let quoted: { endpoint: string; request: InferenceRequest }[]
let prices: Record<string, bigint>
let directory: Record<string, DirectoryEntry>

beforeEach(async () => {
  keysDir = join(await mkdtemp(join(tmpdir(), 'probono-post-')), 'keys')
  await assignGrantKey(keysDir, await createGrantKey(keysDir), {
    grantId: GRANT_ID,
    accountId: GRANT_ACCOUNT,
    labAccountId: '0.0.4004',
  })
  posted = []
  quoted = []
  prices = { [ENDPOINT_1]: 2_500n, [ENDPOINT_2]: 10_000n }
  directory = {
    [NODE_1]: { account: '0.0.11718303', endpoint: ENDPOINT_1 },
    [NODE_2]: { account: '0.0.11718304', endpoint: ENDPOINT_2 },
    'node-3.probono.eth': { account: '0.0.11718305' },
  }
})

const resolve: NameResolver = async (name) => {
  const entry = directory[name]
  return entry ? { status: 'active', ...entry } : null
}

function payeeOf(endpoint: string): string | undefined {
  return Object.values(directory).find((entry) => entry.endpoint === endpoint)?.account
}

function deps(overrides: Partial<PostRequestDeps> = {}): PostRequestDeps {
  return {
    keysDir,
    labName: 'lab-a.probono.eth',
    resolve,
    quote: async (endpoint, request) => {
      quoted.push({ endpoint: String(endpoint), request })
      return sampleQuote({
        amount: prices[String(endpoint)] ?? 0n,
        payTo: payeeOf(String(endpoint)) ?? '0.0.1',
      })
    },
    post: async (message) => {
      posted.push(message)
      return { txId: '0.0.4004-1796375000-000000001', sequenceNumber: 42 }
    },
    ...overrides,
  }
}

const input: PostRequestInput = {
  grantId: GRANT_ID,
  title: 'Protein folding baseline runs',
  specUri: 'https://example.org/specs/protein-fold-01.md',
  specHash: 'a1'.repeat(32),
  fundBy: 1_796_400_000,
  spendBy: 1_797_000_000,
  plan: [
    { provider: NODE_1, model: 'llama-3.1-8b-instruct', calls: 40 },
    { provider: NODE_2, model: 'qwen-2.5-7b', calls: 10 },
  ],
}

async function failure(promise: Promise<unknown>): Promise<ToolsError> {
  const error = await promise.catch((caught: unknown) => caught)
  if (error instanceof ToolsError) return error
  throw new Error(`expected a ToolsError, got ${String(error)}`)
}

describe('postRequest', () => {
  it('prices every line from a live quote, sums the budget and posts the request', async () => {
    const result = await postRequest(input, deps())
    const expected: GrantRequest = {
      v: 1,
      type: 'grant.request',
      grantId: GRANT_ID,
      lab: 'lab-a.probono.eth',
      title: input.title,
      specUri: input.specUri,
      specHash: input.specHash,
      plan: [
        { provider: NODE_1, model: 'llama-3.1-8b-instruct', calls: 40, unitPrice: '2500' },
        { provider: NODE_2, model: 'qwen-2.5-7b', calls: 10, unitPrice: '10000' },
      ],
      budget: '200000',
      fundBy: input.fundBy,
      spendBy: input.spendBy,
      account: GRANT_ACCOUNT,
    }
    expect(posted).toEqual([expected])
    expect(result).toEqual({
      message: expected,
      txId: '0.0.4004-1796375000-000000001',
      sequenceNumber: 42,
      hashscanUrl: 'https://hashscan.io/testnet/transaction/0.0.4004-1796375000-000000001',
    })
  })

  it('quotes each line with the fixed price probe for its model', async () => {
    await postRequest(input, deps())
    expect(quoted.map((entry) => entry.endpoint)).toEqual([ENDPOINT_1, ENDPOINT_2])
    expect(quoted[0]?.request).toMatchObject({
      model: 'llama-3.1-8b-instruct',
      maxTokens: PRICE_PROBE_MAX_TOKENS,
      temperature: 0,
    })
  })

  it('sums exactly beyond the safe integer range of a number', async () => {
    prices[ENDPOINT_1] = 3_333_333_333_333n
    const big = { ...input, plan: [{ provider: NODE_1, model: 'm', calls: 1_000_000 }] }
    const result = await postRequest(big, deps())
    expect(result.message.budget).toBe('3333333333333000000')
  })

  it('refuses a provider name that does not resolve, and posts nothing', async () => {
    const plan = [{ provider: 'node-9.probono.eth', model: 'm', calls: 1 }]
    expect((await failure(postRequest({ ...input, plan }, deps()))).reason).toBe('name_unresolved')
    expect(posted).toEqual([])
  })

  it.each(['delisted', 'unknown'] as const)(
    'refuses a provider whose status is %s, and quotes nothing',
    async (status) => {
      directory[NODE_2] = { account: '0.0.11718304', endpoint: ENDPOINT_2, status }
      const error = await failure(postRequest(input, deps()))
      expect(error.reason).toBe('provider_not_active')
      expect(quoted.map((entry) => entry.endpoint)).not.toContain(ENDPOINT_2)
      expect(posted).toEqual([])
    },
  )

  it('refuses a provider without an endpoint to quote', async () => {
    const plan = [{ provider: 'node-3.probono.eth', model: 'm', calls: 1 }]
    expect((await failure(postRequest({ ...input, plan }, deps()))).reason).toBe('name_unresolved')
  })

  it('refuses a quote whose payee is not the account the name resolves to', async () => {
    const run = postRequest(input, {
      ...deps(),
      quote: async () => sampleQuote({ amount: 1n, payTo: '0.0.1' }),
    })
    expect((await failure(run)).reason).toBe('quote_invalid')
    expect(posted).toEqual([])
  })

  it('refuses a message the shared rules reject, with their reason', async () => {
    const error = await failure(postRequest({ ...input, fundBy: input.spendBy + 1 }, deps()))
    expect(error.reason).toBe('request_invalid')
    expect(error.detail).toContain('deadline_order')
    expect(posted).toEqual([])
  })

  it('refuses a grant this lab holds no key for', async () => {
    const error = await failure(
      postRequest({ ...input, grantId: 'grant-ffffffffffffffff' }, deps()),
    )
    expect(error.reason).toBe('grant_unknown')
  })

  it('reports a failed post as post_failed', async () => {
    const error = await failure(
      postRequest(input, {
        ...deps(),
        post: async () => {
          throw new Error('INSUFFICIENT_PAYER_BALANCE')
        },
      }),
    )
    expect(error.reason).toBe('post_failed')
    expect(error.detail).toContain('INSUFFICIENT_PAYER_BALANCE')
  })
})
