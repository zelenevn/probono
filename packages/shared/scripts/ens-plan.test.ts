import { decodeFunctionData, type Hex, hexToString } from 'viem'
import { describe, expect, it } from 'vitest'
import { EnsNameError } from '../src/ens.ts'
import {
  addLabel,
  checkRecord,
  consoleSnippet,
  diffRecords,
  dropLabel,
  type Plan,
  PlanError,
  parseAssignments,
  planAdmit,
  planDelist,
  planRemove,
  planUpdate,
  resolverAbi,
} from './ens-plan.ts'

/** Decode the multicall back into (dns name, key, value) triples. */
function decoded(plan: Plan) {
  const outer = decodeFunctionData({ abi: resolverAbi, data: plan.data })
  expect(outer.functionName).toBe('multicall')
  return (outer.args[0] as readonly Hex[]).map((call) => {
    expect(call.slice(0, 10)).toBe('0xc7279f88')
    const inner = decodeFunctionData({ abi: resolverAbi, data: call })
    const [name, key, value] = inner.args as readonly [Hex, string, string]
    return { name: hexToString(name), key, value }
  })
}

const dns = (...labels: string[]) =>
  `${labels.map((l) => String.fromCharCode(l.length) + l).join('')}\0`

describe('index merge', () => {
  it('appends a new label and keeps the existing order', () => {
    expect(addLabel('open-models, retired-node,test', 'demo')).toEqual([
      'open-models',
      'retired-node',
      'test',
      'demo',
    ])
  })

  it('reports an already listed label', () => {
    expect(addLabel('a,b', 'b')).toBeNull()
  })

  it('starts an unset index', () => {
    expect(addLabel(null, 'first')).toEqual(['first'])
  })

  it('drops a label and cleans the rest', () => {
    expect(dropLabel('a, b,,b,c', 'b')).toEqual(['a', 'c'])
    expect(dropLabel('a,c', 'b')).toBeNull()
  })
})

describe('planAdmit', () => {
  it('writes the records and the index in one multicall, with DNS-encoded names', () => {
    const plan = planAdmit({
      namespace: 'providers',
      label: 'demo-check',
      account: '0.0.11718303',
      endpoints: { openai: 'https://node.example/v1' },
      models: 'llama-3.3-70b',
      context: 'Demo provider',
      currentIndex: 'open-models,retired-node,test',
    })
    expect(plan.data.slice(0, 10)).toBe('0xac9650d8')
    expect(decoded(plan)).toEqual([
      {
        name: dns('demo-check', 'providers', 'probono', 'eth'),
        key: 'hedera.account',
        value: '0.0.11718303',
      },
      { name: dns('demo-check', 'providers', 'probono', 'eth'), key: 'status', value: 'active' },
      {
        name: dns('demo-check', 'providers', 'probono', 'eth'),
        key: 'agent-endpoint[openai]',
        value: 'https://node.example/v1',
      },
      {
        name: dns('demo-check', 'providers', 'probono', 'eth'),
        key: 'models',
        value: 'llama-3.3-70b',
      },
      {
        name: dns('demo-check', 'providers', 'probono', 'eth'),
        key: 'agent-context',
        value: 'Demo provider',
      },
      {
        name: dns('providers', 'probono', 'eth'),
        key: 'agent-index',
        value: 'open-models,retired-node,test,demo-check',
      },
    ])
    expect(plan.index).toEqual({
      name: 'providers.probono.eth',
      before: ['open-models', 'retired-node', 'test'],
      after: ['open-models', 'retired-node', 'test', 'demo-check'],
    })
  })

  it('leaves the index alone when the label is already listed', () => {
    const plan = planAdmit({
      namespace: 'labs',
      label: 'a',
      account: '0.0.5',
      currentIndex: 'a',
    })
    expect(plan.index).toBeNull()
    expect(decoded(plan).map((w) => w.key)).toEqual(['hedera.account', 'status'])
  })

  it.each([
    [{ namespace: 'nodes' }, EnsNameError],
    [{ label: 'Bad_Label' }, PlanError],
    [{ account: '0.0.x' }, PlanError],
    [{ status: 'paused' }, PlanError],
    [{ endpoints: { grpc: 'https://x' } }, PlanError],
    [{ endpoints: { openai: 'ftp://x' } }, PlanError],
    [{ models: '' }, PlanError],
  ])('refuses %j', (override, error) => {
    expect(() =>
      planAdmit({
        namespace: 'providers',
        label: 'ok',
        account: '0.0.5',
        currentIndex: null,
        ...override,
      }),
    ).toThrow(error)
  })
})

describe('planUpdate', () => {
  it('writes only the given keys and never the index', () => {
    const plan = planUpdate('open-models.providers.probono.eth', {
      'agent-endpoint[http]': 'https://node.example',
      models: '',
    })
    expect(plan.index).toBeNull()
    expect(decoded(plan).map(({ key, value }) => [key, value])).toEqual([
      ['agent-endpoint[http]', 'https://node.example'],
      ['models', ''],
    ])
  })

  it.each<Record<string, string>>([{ 'agent-index': 'x' }, { foo: 'bar' }, { status: '' }])(
    'refuses %j',
    (set) => {
      expect(() => planUpdate('a.providers.probono.eth', set)).toThrow(PlanError)
    },
  )

  it('refuses a namespace name', () => {
    expect(() => planUpdate('providers.probono.eth', { models: 'x' })).toThrow(EnsNameError)
  })

  it('refuses an empty update', () => {
    expect(() => planUpdate('a.providers.probono.eth', {})).toThrow(PlanError)
  })
})

describe('planDelist', () => {
  it('sets status=delisted and keeps the label in the index', () => {
    const plan = planDelist('open-models.providers.probono.eth')
    expect(plan.index).toBeNull()
    expect(decoded(plan)).toEqual([
      {
        name: dns('open-models', 'providers', 'probono', 'eth'),
        key: 'status',
        value: 'delisted',
      },
    ])
  })
})

describe('planRemove', () => {
  it('clears the records that are set and drops the label', () => {
    const plan = planRemove(
      'test.providers.probono.eth',
      { 'hedera.account': '0.0.4901002', status: 'active', models: null, 'agent-context': 'x' },
      'open-models,retired-node,test',
    )
    expect(decoded(plan).map(({ key, value }) => [key, value])).toEqual([
      ['hedera.account', ''],
      ['status', ''],
      ['agent-context', ''],
      ['agent-index', 'open-models,retired-node'],
    ])
  })

  it('refuses when there is nothing to remove', () => {
    expect(() => planRemove('x.providers.probono.eth', {}, 'a,b')).toThrow(PlanError)
  })
})

describe('helpers', () => {
  it('parses key=value on the first =', () => {
    expect(parseAssignments(['a=b=c', 'agent-endpoint[http]=https://x?y=1'])).toEqual({
      a: 'b=c',
      'agent-endpoint[http]': 'https://x?y=1',
    })
    expect(() => parseAssignments(['novalue'])).toThrow(PlanError)
    expect(() => parseAssignments(['a=1', 'a=2'])).toThrow(PlanError)
  })

  it('checks record keys', () => {
    expect(() => checkRecord('status', 'active')).not.toThrow()
    expect(() => checkRecord('hedera.account', '')).not.toThrow()
    expect(() => checkRecord('agent-endpoint', 'https://x')).toThrow(PlanError)
  })

  it('diffs two reads', () => {
    expect(
      diffRecords(
        { 'a|status': 'active', 'a|models': null, 'a|x': '' },
        { 'a|status': 'delisted', 'a|models': null, 'a|x': null },
      ),
    ).toEqual([{ name: 'a', key: 'status', before: 'active', after: 'delisted' }])
  })

  it('prints a console snippet that sends from the operator on Sepolia', () => {
    const snippet = consoleSnippet({ from: '0xabc', to: '0xdef', data: '0x01', gas: 1000n })
    expect(snippet).toContain("chainId: '0xaa36a7'")
    expect(snippet).toContain('"gas": "0x3e8"')
    expect(snippet).toContain('eth_sendTransaction')
  })
})
