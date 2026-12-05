import { writeFileSync } from 'node:fs'
import { createEnsReader, EnsReadError } from '@probono/shared/ens'
import { describe, expect, it } from 'vitest'
import {
  ACCOUNTLESS_NODE,
  ENS_GRANT_ID,
  ENS_LEDGER_NOW,
  ENS_READ_BLOCK,
  type EnsRecords,
  failingEnsClient,
  fakeEnsClient,
  LAB_NAMESPACE_TWIN,
  ledgerPlanning,
  liveLikeRecords,
  MISSING_NODE,
  OPEN_MODELS,
  OPEN_MODELS_ACCOUNT,
  PAUSED_NODE,
  RETIRED_NODE,
  revertingViemClient,
} from '../test/support/ens.ts'
import { tempRegistryPath } from '../test/support/fakes.ts'
import { FEE_PAYER, paymentRequest, USDC } from '../test/support/payments.ts'
import { decidePayment } from './decide-payment.ts'
import { decisionMessage } from './decision-log.ts'
import {
  describeNames,
  ensProviderResolver,
  resolverForNames,
  strictEnsClient,
} from './name-source.ts'
import { ProviderResolverError, type ResolveProvider } from './provider-resolver.ts'

const everyName = [
  OPEN_MODELS,
  RETIRED_NODE,
  PAUSED_NODE,
  ACCOUNTLESS_NODE,
  MISSING_NODE,
  LAB_NAMESPACE_TWIN,
  'node-1.probono.eth',
]

function ensResolver(records: EnsRecords = liveLikeRecords): ResolveProvider {
  return ensProviderResolver(createEnsReader({ client: fakeEnsClient(records) }))
}

function decide(provider: string, resolve: ResolveProvider, options: { payTo?: string } = {}) {
  const lines: string[] = []
  const decision = decidePayment(
    paymentRequest({
      grantId: ENS_GRANT_ID,
      provider,
      payTo: options.payTo ?? OPEN_MODELS_ACCOUNT,
      amount: '10000',
    }),
    {
      ledger: ledgerPlanning(everyName),
      reservations: [],
      now: ENS_LEDGER_NOW,
      usdcTokenId: USDC,
      facilitatorFeePayer: FEE_PAYER,
      resolve,
      perCallCap: null,
      log: (line) => lines.push(line),
    },
  )
  return { decision, lines }
}

describe('ensProviderResolver', () => {
  it('resolves an active provider to its account, status and the Sepolia block it was read at', async () => {
    await expect(ensResolver()(OPEN_MODELS)).resolves.toEqual({
      account: OPEN_MODELS_ACCOUNT,
      status: 'active',
      block: ENS_READ_BLOCK,
    })
  })

  it('reports a delisted provider as delisted', async () => {
    await expect(ensResolver()(RETIRED_NODE)).resolves.toMatchObject({ status: 'delisted' })
  })

  it('reads a status other than exactly active or delisted as unknown', async () => {
    await expect(ensResolver()(PAUSED_NODE)).resolves.toMatchObject({ status: 'unknown' })
  })

  it('answers null for a provider with no hedera.account record', async () => {
    await expect(ensResolver()(ACCOUNTLESS_NODE)).resolves.toBeNull()
  })

  it('answers null for a name that does not exist', async () => {
    await expect(ensResolver()(MISSING_NODE)).resolves.toBeNull()
  })

  it('answers null for a name in another namespace without reading it', async () => {
    const client = fakeEnsClient(liveLikeRecords)
    const resolve = ensProviderResolver(createEnsReader({ client }))
    await expect(resolve(LAB_NAMESPACE_TWIN)).resolves.toBeNull()
    await expect(resolve('node-1.probono.eth')).resolves.toBeNull()
    expect(client.reads).toEqual([])
  })

  it('turns a failed read into a ProviderResolverError that keeps the cause', async () => {
    const resolve = ensProviderResolver(
      createEnsReader({ client: failingEnsClient('connect ECONNREFUSED 127.0.0.1:1') }),
    )
    const error = await resolve(OPEN_MODELS).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(ProviderResolverError)
    expect((error as Error).message).toContain('ECONNREFUSED')
    expect((error as Error).cause).toBeInstanceOf(EnsReadError)
  })

  it('reads ENS again on every lookup, so a delisting takes effect at once', async () => {
    const records: EnsRecords = structuredClone(liveLikeRecords)
    const resolve = ensResolver(records)
    await expect(resolve(OPEN_MODELS)).resolves.toMatchObject({ status: 'active' })
    records[OPEN_MODELS] = { ...records[OPEN_MODELS], status: 'delisted' }
    await expect(resolve(OPEN_MODELS)).resolves.toMatchObject({ status: 'delisted' })
  })
})

describe('strictEnsClient', () => {
  const resolverOver = (client: ReturnType<typeof revertingViemClient>) =>
    ensProviderResolver(createEnsReader({ client: strictEnsClient(client) }))

  it('asks viem for strict reads', async () => {
    const client = revertingViemClient('ResolverNotFound')
    await resolverOver(client)(OPEN_MODELS)
    expect(client.strictFlags.length).toBeGreaterThan(0)
    expect(client.strictFlags.every((flag) => flag === true)).toBe(true)
  })

  it.each(['ResolverNotFound', 'ResolverNotContract'] as const)(
    'reads a %s revert as an unset record',
    async (errorName) => {
      await expect(resolverOver(revertingViemClient(errorName))(OPEN_MODELS)).resolves.toBeNull()
    },
  )

  it.each(['HttpError', 'ResolverError'] as const)(
    'turns a %s revert into a resolver failure, not a missing name',
    async (errorName) => {
      const error = await resolverOver(revertingViemClient(errorName))(OPEN_MODELS).catch(
        (caught: unknown) => caught,
      )
      expect(error).toBeInstanceOf(ProviderResolverError)
      expect((error as Error).cause).toBeInstanceOf(EnsReadError)
    },
  )

  it('refuses a payment with resolver_failed when the gateway behind the resolver fails', async () => {
    const resolve = resolverOver(revertingViemClient('HttpError'))
    const { decision } = decide(OPEN_MODELS, resolve)
    await expect(decision).resolves.toMatchObject({ approved: false, reason: 'resolver_failed' })
  })
})

describe('payment decisions on ENS names', () => {
  it('approves the active provider with its own account and keeps the block', async () => {
    const { decision } = decide(OPEN_MODELS, ensResolver())
    await expect(decision).resolves.toMatchObject({
      approved: true,
      resolved: { account: OPEN_MODELS_ACCOUNT, block: ENS_READ_BLOCK },
    })
  })

  it.each([
    ['a delisted provider', RETIRED_NODE, 'provider_delisted'],
    ['an unknown status', PAUSED_NODE, 'provider_status_unknown'],
    ['a missing account record', ACCOUNTLESS_NODE, 'provider_not_found'],
    ['a name that does not exist', MISSING_NODE, 'provider_not_found'],
    ['a name in the labs namespace', LAB_NAMESPACE_TWIN, 'provider_not_found'],
    ['a name outside probono.eth namespaces', 'node-1.probono.eth', 'provider_not_found'],
  ])('refuses %s', async (_case, provider, reason) => {
    const { decision } = decide(provider, ensResolver())
    await expect(decision).resolves.toMatchObject({ approved: false, reason })
  })

  it('refuses the active provider when the lab asks to pay another account', async () => {
    const { decision } = decide(OPEN_MODELS, ensResolver(), { payTo: '0.0.4901002' })
    await expect(decision).resolves.toMatchObject({
      approved: false,
      reason: 'payee_mismatch',
      resolved: { account: OPEN_MODELS_ACCOUNT, block: ENS_READ_BLOCK },
    })
  })

  it('refuses with resolver_failed when ENS cannot be read, and logs the cause', async () => {
    const resolve = ensProviderResolver(
      createEnsReader({ client: failingEnsClient('HTTP request failed: 503') }),
    )
    const { decision, lines } = decide(OPEN_MODELS, resolve)
    await expect(decision).resolves.toEqual({
      approved: false,
      reason: 'resolver_failed',
      resolved: null,
    })
    expect(lines.join('\n')).toContain('503')
  })

  it('publishes the resolved account and the Sepolia block with the decision', async () => {
    const request = paymentRequest({ grantId: ENS_GRANT_ID, provider: RETIRED_NODE })
    const { decision } = decide(RETIRED_NODE, ensResolver())
    const refused = await decision
    if (refused.approved) throw new Error('expected a refusal')
    expect(decisionMessage(request, refused)).toMatchObject({
      provider: RETIRED_NODE,
      resolvedAccount: OPEN_MODELS_ACCOUNT,
      ensBlock: ENS_READ_BLOCK,
      reason: 'provider_delisted',
    })
  })
})

describe('resolverForNames', () => {
  it('reads the stand-in file when the file source is chosen', async () => {
    const path = tempRegistryPath('names').replace(/grants\.json$/, 'providers.json')
    writeFileSync(
      path,
      JSON.stringify({
        block: 9,
        providers: { 'provider.providers.probono.eth': { account: '0.0.5', status: 'active' } },
      }),
    )
    const resolve = resolverForNames({ source: 'file', path })
    await expect(resolve('provider.providers.probono.eth')).resolves.toEqual({
      account: '0.0.5',
      status: 'active',
      block: 9,
    })
  })

  it('reads ENS through the configured RPC only, so a dead RPC is a resolver failure', async () => {
    const resolve = resolverForNames({ source: 'ens', rpcUrl: 'http://127.0.0.1:1' })
    await expect(resolve(OPEN_MODELS)).rejects.toThrow(ProviderResolverError)
  })
})

describe('describeNames', () => {
  it('says the configured RPC without naming any part of its URL', () => {
    expect(
      describeNames({ source: 'ens', rpcUrl: 'https://key-in-host.example.com/v2/secret-api-key' }),
    ).toBe('ENS on Sepolia through the configured RPC')
  })

  it('names the public RPC when none is configured', () => {
    expect(describeNames({ source: 'ens', rpcUrl: null })).toContain(
      'ethereum-sepolia-rpc.publicnode.com',
    )
  })

  it('names the stand-in file', () => {
    expect(describeNames({ source: 'file', path: '/etc/probono/names.json' })).toContain(
      'stand-in provider directory /etc/probono/names.json',
    )
  })
})
