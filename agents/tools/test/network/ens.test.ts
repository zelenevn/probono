import { PrivateKey } from '@hiero-ledger/sdk'
import type { GrantRequest } from '@probono/shared'
import { describe, expect, it } from 'vitest'
import { ensNameResolver, sepoliaEnsReader } from '../../src/ens-names.ts'
import { ToolsError } from '../../src/errors.ts'
import { payableProvider } from '../../src/grant-call.ts'
import { verifyRequest } from '../../src/verify-request.ts'
import { notFound } from '../support/world.ts'

const OPEN_MODELS = 'open-models.providers.probono.eth'
const RETIRED_NODE = 'retired-node.providers.probono.eth'
const TEST_NODE = 'test.providers.probono.eth'
const UNADMITTED_LAB = 'lab-a.labs.probono.eth'
const DEAD_RPC = 'http://127.0.0.1:1'

const rpcUrl = process.env.SEPOLIA_RPC_URL?.trim() || null
const reader = sepoliaEnsReader(rpcUrl)
const resolve = ensNameResolver(reader)

async function toolsErrorOf(promise: Promise<unknown>): Promise<ToolsError> {
  const error = await promise.catch((thrown: unknown) => thrown)
  if (error instanceof ToolsError) return error
  throw new Error(`expected a ToolsError, got ${String(error)}`)
}

function grantRequest(lab: string): GrantRequest {
  return {
    v: 1,
    type: 'grant.request',
    grantId: 'grant-ens-network-01',
    lab,
    title: 'ENS network check',
    specUri: 'https://example.org/spec.md',
    specHash: 'a1'.repeat(32),
    plan: [{ provider: OPEN_MODELS, model: 'llama-3.3-70b', calls: 1, unitPrice: '1000' }],
    budget: '1000',
    fundBy: 1_796_400_000,
    spendBy: 1_797_000_000,
    account: '0.0.5005',
  }
}

function verify(lab: string, resolver = resolve) {
  return verifyRequest(
    { sequenceNumber: 1, payer: '0.0.4004', request: grantRequest(lab) },
    {
      resolve: resolver,
      fetch: (async () => notFound()) as typeof fetch,
      policyKeyHex: PrivateKey.generateED25519().publicKey.toStringRaw(),
      mandate: { maxPerGrant: 1_000n, maxSharePercent: 100, totalBudget: 1_000n },
      donations: [],
    },
  )
}

describe('names live on Sepolia, read by the tools', () => {
  it('resolves the providers under providers.probono.eth, each with a block', async () => {
    const [open, retired, test] = await Promise.all([
      resolve(OPEN_MODELS, 'providers'),
      resolve(RETIRED_NODE, 'providers'),
      resolve(TEST_NODE, 'providers'),
    ])
    console.log(JSON.stringify({ [OPEN_MODELS]: open, [RETIRED_NODE]: retired, [TEST_NODE]: test }))
    expect(open).toMatchObject({ account: '0.0.11718303', status: 'active' })
    expect(retired).toMatchObject({ account: '0.0.11718303', status: 'delisted' })
    expect(test).toMatchObject({ account: '0.0.4901002', status: 'active' })
    expect(open?.block).toBeGreaterThan(10_000_000)
  })

  it('does not resolve a provider name asked for under labs', async () => {
    expect(await resolve(OPEN_MODELS, 'labs')).toBeNull()
  })

  it('calls a provider by name only through its endpoint record', async () => {
    const resolved = await resolve(OPEN_MODELS, 'providers')
    if (resolved?.endpoint) {
      expect(await payableProvider(OPEN_MODELS, resolve)).toMatchObject({
        endpoint: resolved.endpoint,
      })
      return
    }
    const error = await toolsErrorOf(payableProvider(OPEN_MODELS, resolve))
    console.log(`${OPEN_MODELS}: ${error.message}`)
    expect(error.reason).toBe('name_unresolved')
    expect(error.detail).toContain('cannot be called by name')
  })

  it('lists who is admitted in each namespace today', async () => {
    const [labs, donors, providers] = await Promise.all([
      reader.resolveNamespace('labs'),
      reader.resolveNamespace('donors'),
      reader.resolveNamespace('providers'),
    ])
    const shown = (value: unknown) =>
      JSON.stringify(value, (_key, item) => (typeof item === 'bigint' ? Number(item) : item))
    console.log(shown({ labs, donors, providers }))
    expect(providers.agents.map((agent) => agent.name)).toContain(OPEN_MODELS)
  })

  it('fails the lab check for a lab that is not admitted', async () => {
    const result = await verify(UNADMITTED_LAB)
    console.log(JSON.stringify(result.checks))
    expect(result.checks.labName).toEqual({
      ok: false,
      reason: `${UNADMITTED_LAB} does not resolve under labs.probono.eth`,
    })
    expect(result.checks.providers.ok).toBe(true)
  })

  it('raises resolver_failed, never "does not resolve", when the RPC is a dead port', async () => {
    const dead = ensNameResolver(sepoliaEnsReader(DEAD_RPC))
    const direct = await toolsErrorOf(dead(OPEN_MODELS, 'providers'))
    const verifying = await toolsErrorOf(verify(UNADMITTED_LAB, dead))
    console.log(`dead RPC: ${direct.message}`)
    expect(direct.reason).toBe('resolver_failed')
    expect(verifying.reason).toBe('resolver_failed')
  })
})
