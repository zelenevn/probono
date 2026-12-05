import { describe, expect, it, vi } from 'vitest'
import {
  createEnsReader,
  EnsNameError,
  EnsReadError,
  type EnsTextClient,
  isMissingState,
  parseAgentName,
  parseIndex,
  providerResolver,
} from './ens.ts'

const OPEN = 'open-models.providers.probono.eth'
const RETIRED = 'retired-node.providers.probono.eth'

type Records = Record<string, Record<string, string>>

const live: Records = {
  'providers.probono.eth': { 'agent-index': 'open-models,retired-node,test' },
  [OPEN]: {
    'hedera.account': '0.0.11718303',
    status: 'active',
    models: 'llama-3.3-70b',
    'agent-context': 'Open models provider',
    'agent-endpoint[http]': 'https://node.example/http',
  },
  [RETIRED]: { 'hedera.account': '0.0.11718303', status: 'delisted' },
  'test.providers.probono.eth': { 'hedera.account': '0.0.4901002', status: 'active' },
}

function stubClient(
  records: Records,
  behaviour: { head?: bigint; failAtBlock?: Error; fail?: Error } = {},
): EnsTextClient & { calls: Array<{ name: string; key: string; blockNumber?: bigint }> } {
  const calls: Array<{ name: string; key: string; blockNumber?: bigint }> = []
  return {
    calls,
    getBlockNumber: async () => behaviour.head ?? 100n,
    getEnsText: async (args) => {
      calls.push(args)
      if (behaviour.fail) throw behaviour.fail
      if (behaviour.failAtBlock && args.blockNumber !== undefined) throw behaviour.failAtBlock
      return records[args.name]?.[args.key] ?? null
    },
  }
}

const pruned = () => new Error('missing trie node abc (path ) state is not available')

describe('parseAgentName', () => {
  it('accepts an agent name and normalises it', () => {
    expect(parseAgentName('Open-Models.Providers.probono.eth')).toEqual({
      name: OPEN,
      namespace: 'providers',
      label: 'open-models',
    })
  })

  it('accepts a namespace name', () => {
    expect(parseAgentName('labs.probono.eth')).toEqual({
      name: 'labs.probono.eth',
      namespace: 'labs',
      label: null,
    })
  })

  it.each([
    'probono.eth',
    'x.other.probono.eth',
    'a.b.providers.probono.eth',
    'open-models.providers.example.eth',
    '-bad.providers.probono.eth',
    'bad-.providers.probono.eth',
    'café.providers.probono.eth',
    `${'a'.repeat(70)}.providers.probono.eth`,
    'a..providers.probono.eth',
  ])('refuses %s', (name) => {
    expect(() => parseAgentName(name)).toThrow(EnsNameError)
  })
})

describe('parseIndex', () => {
  it('trims, deduplicates and drops empty or invalid labels, keeping order', () => {
    expect(parseIndex(' b, a ,,b, Bad ,a.b, c ')).toEqual(['b', 'a', 'c'])
  })

  it('reads an unset index as empty', () => {
    expect(parseIndex(null)).toEqual([])
    expect(parseIndex('')).toEqual([])
  })
})

describe('isMissingState', () => {
  it.each([
    'missing trie node',
    'header not found: pruned',
    'historical state unavailable',
    'archive node required',
  ])('recognises %s', (message) => {
    expect(isMissingState(new Error(message))).toBe(true)
  })

  it('does not treat a timeout as missing state', () => {
    expect(isMissingState(new Error('request timed out'))).toBe(false)
  })
})

describe('createEnsReader', () => {
  it('resolves an agent at one block', async () => {
    const client = stubClient(live, { head: 12_345n })
    const agent = await createEnsReader({ client }).resolveAgent(OPEN)
    expect(agent).toEqual({
      name: OPEN,
      account: '0.0.11718303',
      status: 'active',
      endpoints: { http: 'https://node.example/http' },
      endpoint: 'https://node.example/http',
      models: 'llama-3.3-70b',
      context: 'Open models provider',
      block: 12_345n,
      readAt: 'block',
    })
    expect(new Set(client.calls.map((c) => c.blockNumber))).toEqual(new Set([12_345n]))
  })

  it('prefers the first configured endpoint protocol', async () => {
    const records = {
      [OPEN]: {
        'agent-endpoint[http]': 'https://h',
        'agent-endpoint[openai]': 'https://o',
      },
    }
    const agent = await createEnsReader({ client: stubClient(records) }).resolveAgent(OPEN)
    expect(agent.endpoints).toEqual({ openai: 'https://o', http: 'https://h' })
    expect(agent.endpoint).toBe('https://o')
  })

  it('reads absent records as null and unknown', async () => {
    const agent = await createEnsReader({ client: stubClient({}) }).resolveAgent(
      'nobody.labs.probono.eth',
    )
    expect(agent).toMatchObject({
      account: null,
      status: 'unknown',
      endpoints: {},
      endpoint: null,
      models: null,
      context: null,
    })
  })

  it.each([
    ['0.0.abc', null],
    ['0.0.5 ', '0.0.5'],
    ['0x1234', null],
    ['1.2.3', '1.2.3'],
  ])('reads hedera.account %j as %j', async (account, expected) => {
    const client = stubClient({ [OPEN]: { 'hedera.account': account } })
    const agent = await createEnsReader({ client }).resolveAgent(OPEN)
    expect(agent.account).toBe(expected)
  })

  it.each(['Active', 'paused', ''])('reads status %j as unknown', async (status) => {
    const client = stubClient({ [OPEN]: { status } })
    const agent = await createEnsReader({ client }).resolveAgent(OPEN)
    expect(agent.status).toBe('unknown')
  })

  it('reads at the requested block', async () => {
    const client = stubClient(live)
    const agent = await createEnsReader({ client }).resolveAgent(OPEN, { blockNumber: 7n })
    expect(agent.block).toBe(7n)
    expect(client.calls.every((c) => c.blockNumber === 7n)).toBe(true)
  })

  it('falls back to the head when the block is pruned', async () => {
    const client = stubClient(live, { failAtBlock: pruned() })
    const agent = await createEnsReader({ client }).resolveAgent(OPEN)
    expect(agent).toMatchObject({ account: '0.0.11718303', block: 100n, readAt: 'head' })
  })

  it('throws EnsReadError on a transport failure', async () => {
    const client = stubClient(live, { fail: new Error('fetch failed') })
    await expect(createEnsReader({ client }).resolveAgent(OPEN)).rejects.toThrow(EnsReadError)
  })

  it('throws EnsReadError when the head read also fails', async () => {
    const client = stubClient(live, { fail: pruned() })
    await expect(createEnsReader({ client }).resolveAgent(OPEN)).rejects.toThrow(EnsReadError)
  })

  it('throws EnsReadError when the block number cannot be read', async () => {
    const client = stubClient(live)
    client.getBlockNumber = vi.fn().mockRejectedValue(new Error('connection refused'))
    await expect(createEnsReader({ client }).blockNumber()).rejects.toThrow(EnsReadError)
  })

  it('throws EnsNameError for a name outside the namespaces, without a read', async () => {
    const client = stubClient(live)
    await expect(createEnsReader({ client }).resolveAgent('vitalik.eth')).rejects.toThrow(
      EnsNameError,
    )
    expect(client.calls).toEqual([])
  })

  it('lists the index as full names', async () => {
    const client = stubClient({
      'providers.probono.eth': { 'agent-index': 'open-models, test,open-models,,' },
    })
    await expect(createEnsReader({ client }).listAgents('providers')).resolves.toEqual([
      OPEN,
      'test.providers.probono.eth',
    ])
  })

  it('lists an unset index as empty', async () => {
    await expect(createEnsReader({ client: stubClient({}) }).listAgents('labs')).resolves.toEqual(
      [],
    )
  })

  it('refuses an unknown namespace', async () => {
    await expect(createEnsReader({ client: stubClient({}) }).listAgents('nodes')).rejects.toThrow(
      EnsNameError,
    )
  })

  it('resolves a namespace at one block', async () => {
    const client = stubClient(live, { head: 55n })
    const result = await createEnsReader({ client }).resolveNamespace('providers')
    expect(result.block).toBe(55n)
    expect(result.readAt).toBe('block')
    expect(result.agents.map((a) => [a.name, a.account, a.status])).toEqual([
      [OPEN, '0.0.11718303', 'active'],
      [RETIRED, '0.0.11718303', 'delisted'],
      ['test.providers.probono.eth', '0.0.4901002', 'active'],
    ])
    expect(client.calls.every((c) => c.blockNumber === 55n)).toBe(true)
  })

  it('re-reads the whole namespace at the head when the block is pruned', async () => {
    const client = stubClient(live, { failAtBlock: pruned() })
    const result = await createEnsReader({ client }).resolveNamespace('providers')
    expect(result.readAt).toBe('head')
    expect(result.agents.every((a) => a.readAt === 'head')).toBe(true)
    expect(result.agents).toHaveLength(3)
  })
})

describe('providerResolver', () => {
  const resolve = providerResolver(createEnsReader({ client: stubClient(live, { head: 9n }) }))

  it('answers account, status and block like the signer stand-in', async () => {
    await expect(resolve(OPEN)).resolves.toEqual({
      account: '0.0.11718303',
      status: 'active',
      block: 9,
    })
    await expect(resolve(RETIRED)).resolves.toMatchObject({ status: 'delisted' })
  })

  it.each([
    'unknown.providers.probono.eth',
    'someone.labs.probono.eth',
    'providers.probono.eth',
    'node-1.probono.eth',
    'not a name',
  ])('answers null for %s', async (name) => {
    await expect(resolve(name)).resolves.toBeNull()
  })

  it('maps read failures to the caller error type', async () => {
    class CallerError extends Error {}
    const failing = providerResolver(
      createEnsReader({ client: stubClient(live, { fail: new Error('fetch failed') }) }),
      { mapError: (error) => new CallerError(error.message) },
    )
    await expect(failing(OPEN)).rejects.toThrow(CallerError)
  })

  it('rethrows read failures as EnsReadError by default', async () => {
    const failing = providerResolver(
      createEnsReader({ client: stubClient(live, { fail: new Error('fetch failed') }) }),
    )
    await expect(failing(OPEN)).rejects.toThrow(EnsReadError)
  })
})
