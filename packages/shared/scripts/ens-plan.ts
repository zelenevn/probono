import { encodeFunctionData, type Hex, parseAbi, toHex } from 'viem'
import { packetToBytes } from 'viem/ens'
import {
  agentKeys,
  assertNamespace,
  EnsNameError,
  endpointKey,
  ens,
  formatIndex,
  hederaAccountPattern,
  labelPattern,
  namespaceName,
  parseAgentName,
  parseIndex,
  recordKeys,
} from '../src/ens.ts'

/** The deployed PermissionedResolver takes DNS-encoded names (decision 0002). */
export const resolverAbi = parseAbi([
  'function setText(bytes name, string key, string value)',
  'function multicall(bytes[] data) returns (bytes[] results)',
])

export type TextWrite = { name: string; key: string; value: string }

export type IndexChange = { name: string; before: string[]; after: string[] }

export type Plan = {
  summary: string
  writes: TextWrite[]
  /** Set when the plan rewrites `agent-index`. */
  index: IndexChange | null
  /** Calldata for `multicall(bytes[])` on the resolver. */
  data: Hex
}

export class PlanError extends Error {
  override name = 'PlanError'
}

const endpointKeyPattern = /^agent-endpoint\[([a-z0-9-]+)\]$/

/** Check a record key and value an operator may write to an agent. Empty value clears. */
export function checkRecord(key: string, value: string): void {
  const endpoint = endpointKeyPattern.exec(key)
  if (endpoint) {
    if (!ens.endpointProtocols.includes(endpoint[1] ?? '')) {
      throw new PlanError(
        `endpoint protocol ${endpoint[1]} is not configured: use one of ${ens.endpointProtocols.join(', ')}`,
      )
    }
    if (value !== '' && !/^https?:\/\/\S+$/.test(value)) {
      throw new PlanError(`${key} must be an http(s) URL, got ${JSON.stringify(value)}`)
    }
    return
  }
  switch (key) {
    case recordKeys.account:
      if (value !== '' && !hederaAccountPattern.test(value)) {
        throw new PlanError(`hedera.account must look like 0.0.123, got ${JSON.stringify(value)}`)
      }
      return
    case recordKeys.status:
      if (value !== 'active' && value !== 'delisted') {
        throw new PlanError(`status must be active or delisted, got ${JSON.stringify(value)}`)
      }
      return
    case recordKeys.models:
    case recordKeys.context:
      return
    default:
      throw new PlanError(
        `unknown record key ${JSON.stringify(key)}: use one of ${agentKeys.join(', ')}`,
      )
  }
}

export function encodeWrites(writes: readonly TextWrite[]): Hex {
  const calls = writes.map(({ name, key, value }) =>
    encodeFunctionData({
      abi: resolverAbi,
      functionName: 'setText',
      args: [toHex(packetToBytes(name)), key, value],
    }),
  )
  return encodeFunctionData({ abi: resolverAbi, functionName: 'multicall', args: [calls] })
}

function plan(summary: string, writes: TextWrite[], index: IndexChange | null): Plan {
  const all = index
    ? [...writes, { name: index.name, key: ens.indexKey, value: formatIndex(index.after) }]
    : writes
  if (all.length === 0) throw new PlanError('nothing to write')
  return { summary, writes: all, index, data: encodeWrites(all) }
}

/** The index with `label` added at the end, or null when it is already listed. */
export function addLabel(current: string | null, label: string): string[] | null {
  const labels = parseIndex(current)
  return labels.includes(label) ? null : [...labels, label]
}

/** The index without `label`, or null when it is not listed. */
export function dropLabel(current: string | null, label: string): string[] | null {
  const labels = parseIndex(current)
  return labels.includes(label) ? labels.filter((l) => l !== label) : null
}

function agentName(name: string): { name: string; namespace: string; label: string } {
  const parsed = parseAgentName(name)
  if (parsed.label === null) {
    throw new EnsNameError(`${parsed.name} is a namespace, not an agent`)
  }
  return { ...parsed, label: parsed.label }
}

export type AdmitInput = {
  namespace: string
  label: string
  account: string
  status?: string
  endpoints?: Record<string, string>
  models?: string
  context?: string
  /** `agent-index` as read just before building the plan. */
  currentIndex: string | null
}

/** Write an agent's records and add its label to the index, in one multicall. */
export function planAdmit(input: AdmitInput): Plan {
  assertNamespace(input.namespace)
  if (!labelPattern.test(input.label)) {
    throw new PlanError(
      `label ${JSON.stringify(input.label)} must be lowercase letters, digits and inner hyphens`,
    )
  }
  const { name } = agentName(`${input.label}.${namespaceName(input.namespace)}`)
  const records: Array<[string, string | undefined]> = [
    [recordKeys.account, input.account],
    [recordKeys.status, input.status ?? 'active'],
    ...Object.entries(input.endpoints ?? {}).map(
      ([protocol, url]) => [endpointKey(protocol), url] as [string, string],
    ),
    [recordKeys.models, input.models],
    [recordKeys.context, input.context],
  ]
  const writes: TextWrite[] = []
  for (const [key, value] of records) {
    if (value === undefined) continue
    if (value === '') throw new PlanError(`${key} must not be empty when admitting`)
    checkRecord(key, value)
    writes.push({ name, key, value })
  }
  const after = addLabel(input.currentIndex, input.label)
  const index = after
    ? { name: namespaceName(input.namespace), before: parseIndex(input.currentIndex), after }
    : null
  return plan(`admit ${name}${index ? '' : ' (already in the index)'}`, writes, index)
}

/** Change some of an agent's records; the index is left alone. */
export function planUpdate(name: string, set: Record<string, string>): Plan {
  const agent = agentName(name)
  const writes = Object.entries(set).map(([key, value]) => {
    checkRecord(key, value)
    return { name: agent.name, key, value }
  })
  return plan(`update ${agent.name}`, writes, null)
}

/** Set status=delisted. The label stays in the index so the directory still shows it. */
export function planDelist(name: string): Plan {
  const agent = agentName(name)
  return plan(
    `delist ${agent.name}`,
    [{ name: agent.name, key: recordKeys.status, value: 'delisted' }],
    null,
  )
}

/** Clear every record the agent has set and drop its label from the index. */
export function planRemove(
  name: string,
  current: Record<string, string | null>,
  currentIndex: string | null,
): Plan {
  const agent = agentName(name)
  const writes = agentKeys
    .filter((key) => (current[key] ?? '') !== '')
    .map((key) => ({ name: agent.name, key, value: '' }))
  const after = dropLabel(currentIndex, agent.label)
  const index = after
    ? { name: namespaceName(agent.namespace), before: parseIndex(currentIndex), after }
    : null
  return plan(`remove ${agent.name}`, writes, index)
}

/** Parse `key=value` arguments; the first `=` splits. */
export function parseAssignments(args: readonly string[]): Record<string, string> {
  const set: Record<string, string> = {}
  for (const arg of args) {
    const at = arg.indexOf('=')
    if (at <= 0) throw new PlanError(`expected key=value, got ${JSON.stringify(arg)}`)
    const key = arg.slice(0, at)
    if (Object.hasOwn(set, key)) throw new PlanError(`${key} given twice`)
    set[key] = arg.slice(at + 1)
  }
  return set
}

export type Change = { name: string; key: string; before: string | null; after: string | null }

/** Records whose value differs between two reads, keyed `name|key`. */
export function diffRecords(
  before: Record<string, string | null>,
  after: Record<string, string | null>,
): Change[] {
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])]
  return keys.flatMap((id) => {
    const [name = '', key = ''] = id.split('|')
    const b = before[id] || null
    const a = after[id] || null
    return a === b ? [] : [{ name, key, before: b, after: a }]
  })
}

/** Browser-console snippet that sends the transaction from an injected wallet (decision 0002). */
export function consoleSnippet(tx: { from: string; to: string; data: Hex; gas: bigint }): string {
  const chainId = toHex(ens.chainId)
  return [
    `// Paste into the devtools console of any https page with the operator's wallet installed.`,
    `// Connect first: some wallets (Zerion) refuse to switch chains for a site that is not connected.`,
    `(async () => {`,
    `const tx = ${JSON.stringify({ from: tx.from, to: tx.to, data: tx.data, gas: toHex(tx.gas) }, null, 2)}`,
    `const eth = window.ethereum`,
    `const [from] = await eth.request({ method: 'eth_requestAccounts' })`,
    `if (from.toLowerCase() !== tx.from.toLowerCase()) throw new Error('Select the operator account ' + tx.from + ', current: ' + from)`,
    `try { await eth.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '${chainId}' }] }) } catch (e) { console.warn('switch failed:', e.message) }`,
    `if ((await eth.request({ method: 'eth_chainId' })) !== '${chainId}') throw new Error('Switch the wallet to Sepolia by hand, then paste again')`,
    `const hash = await eth.request({ method: 'eth_sendTransaction', params: [tx] })`,
    `console.log('https://sepolia.etherscan.io/tx/' + hash)`,
    `})()`,
  ].join('\n')
}
