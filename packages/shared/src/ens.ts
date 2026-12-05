import {
  BaseError,
  type Chain,
  createPublicClient,
  type FallbackTransport,
  fallback,
  http,
  type PublicClient,
} from 'viem'
import { sepolia } from 'viem/chains'
import { normalize } from 'viem/ens'
import { config } from './config.ts'

/**
 * Read Probono's ENS namespace (decision 0002): agents are text records on
 * `<label>.<namespace>.probono.eth`, and `agent-index` on the namespace name lists their labels.
 * Everything is read through the Universal Resolver of viem's `sepolia` chain; no registry or
 * resolver address appears here.
 */
export const ens = config.ens

/** Keyless Sepolia RPC that answers `eth_call` at recent blocks (not an archive node). */
export const PUBLIC_SEPOLIA_RPC = 'https://ethereum-sepolia-rpc.publicnode.com'

export const recordKeys = {
  account: 'hedera.account',
  status: 'status',
  models: 'models',
  context: 'agent-context',
} as const

export const endpointKey = (protocol: string): string => `agent-endpoint[${protocol}]`

/** Every text record an agent carries, in a fixed order. */
export const agentKeys: readonly string[] = [
  ...Object.values(recordKeys),
  ...ens.endpointProtocols.map(endpointKey),
]

export const labelPattern = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/
export const hederaAccountPattern = /^\d+\.\d+\.\d+$/
const MAX_NAME_LENGTH = 80

export type AgentStatus = 'active' | 'delisted' | 'unknown'
export type ReadAt = 'block' | 'head'

export type ResolvedAgent = {
  name: string
  /** Hedera account ID, or null when unset or not of the form `0.0.123`. */
  account: string | null
  status: AgentStatus
  /** URL per protocol, for each configured protocol whose `agent-endpoint[...]` record is set. */
  endpoints: Record<string, string>
  /** The first configured protocol's endpoint that is set. */
  endpoint: string | null
  models: string | null
  context: string | null
  /** The block the records were read at, or first observed at when `readAt` is `head`. */
  block: bigint
  /** `head`: the RPC had pruned `block`, so the records were read at the moving chain head. */
  readAt: ReadAt
}

export type ResolvedNamespace = {
  namespace: string
  block: bigint
  readAt: ReadAt
  agents: ResolvedAgent[]
}

export type RecordRead = {
  name: string
  values: Record<string, string | null>
  block: bigint
  readAt: ReadAt
}

/** The two client methods the reader needs; a viem `PublicClient` has both. */
export type EnsTextClient = {
  getBlockNumber(): Promise<bigint>
  getEnsText(args: { name: string; key: string; blockNumber?: bigint }): Promise<string | null>
}

/** An RPC, transport or contract failure. A record that is simply unset is `null`, never this. */
export class EnsReadError extends Error {
  override name = 'EnsReadError'
}

/** A name outside the configured namespaces, or one ENS cannot normalise. */
export class EnsNameError extends Error {
  override name = 'EnsNameError'
}

export type AgentName = {
  /** Normalised full name. */
  name: string
  namespace: string
  /** The agent's label, or null for the namespace name itself. */
  label: string | null
}

export const namespaceName = (namespace: string): string => `${namespace}.${ens.parent}`

export function assertNamespace(namespace: string): string {
  if (!ens.namespaces.includes(namespace)) {
    throw new EnsNameError(
      `unknown namespace ${JSON.stringify(namespace)}: expected one of ${ens.namespaces.join(', ')}`,
    )
  }
  return namespace
}

/** Normalise a name and check it is a namespace name or `<label>.<namespace>.<parent>`. */
export function parseAgentName(name: string): AgentName {
  let normalized: string
  try {
    normalized = normalize(name.trim())
  } catch (error) {
    throw new EnsNameError(`not a valid ENS name: ${JSON.stringify(name)}`, { cause: error })
  }
  if (normalized.length > MAX_NAME_LENGTH) {
    throw new EnsNameError(`${normalized} is longer than ${MAX_NAME_LENGTH} characters`)
  }
  const suffix = `.${ens.parent}`
  if (normalized.endsWith(suffix)) {
    const parts = normalized.slice(0, -suffix.length).split('.')
    const namespace = parts.at(-1) ?? ''
    if (ens.namespaces.includes(namespace)) {
      if (parts.length === 1) return { name: normalized, namespace, label: null }
      const label = parts[0] ?? ''
      if (parts.length === 2 && labelPattern.test(label)) {
        return { name: normalized, namespace, label }
      }
    }
  }
  throw new EnsNameError(
    `${normalized} is not <label>.<namespace>${suffix} for a namespace in ${ens.namespaces.join(', ')} (labels: lowercase letters, digits, inner hyphens)`,
  )
}

/** Labels in an `agent-index` value: trimmed, deduplicated, in order; invalid labels are dropped. */
export function parseIndex(value: string | null | undefined): string[] {
  const labels = (value ?? '').split(',').map((label) => label.trim())
  return [...new Set(labels.filter((label) => labelPattern.test(label)))]
}

export const formatIndex = (labels: readonly string[]): string => labels.join(',')

const clean = (value: string | null | undefined): string | null => {
  const trimmed = value?.trim()
  return trimmed ? trimmed : null
}

export const parseStatus = (value: string | null): AgentStatus =>
  value === 'active' || value === 'delisted' ? value : 'unknown'

export const parseAccount = (value: string | null): string | null =>
  value !== null && hederaAccountPattern.test(value) ? value : null

const errorText = (error: unknown): string =>
  error instanceof BaseError
    ? `${error.details ?? ''} ${error.message}`
    : error instanceof Error
      ? error.message
      : String(error)

/** The RPC has pruned the state at that block (publicnode keeps only recent blocks). */
export const isMissingState = (error: unknown): boolean =>
  /archive|pruned|missing trie|historical state|state .*not available/i.test(errorText(error))

const shortError = (error: unknown): string =>
  error instanceof BaseError ? error.shortMessage : errorText(error)

function readError(what: string, error: unknown): EnsReadError {
  if (error instanceof EnsReadError) return error
  return new EnsReadError(`${what}: ${shortError(error)}`, { cause: error })
}

export function toAgent(read: RecordRead): ResolvedAgent {
  const value = (key: string) => clean(read.values[key])
  const endpoints: Record<string, string> = {}
  for (const protocol of ens.endpointProtocols) {
    const url = value(endpointKey(protocol))
    if (url) endpoints[protocol] = url
  }
  return {
    name: read.name,
    account: parseAccount(value(recordKeys.account)),
    status: parseStatus(value(recordKeys.status)),
    endpoints,
    endpoint: ens.endpointProtocols.map((p) => endpoints[p]).find(Boolean) ?? null,
    models: value(recordKeys.models),
    context: value(recordKeys.context),
    block: read.block,
    readAt: read.readAt,
  }
}

export type SepoliaClient = PublicClient<FallbackTransport, Chain>

/** A Sepolia client: `rpcUrl` first (when given), the keyless public RPC as the fallback. */
export function createSepoliaClient(rpcUrl?: string): SepoliaClient {
  const rpc = (url: string) => http(url, { timeout: 10_000, retryCount: 1 })
  const urls =
    rpcUrl && rpcUrl !== PUBLIC_SEPOLIA_RPC ? [rpcUrl, PUBLIC_SEPOLIA_RPC] : [PUBLIC_SEPOLIA_RPC]
  return createPublicClient({
    chain: sepolia,
    // Reads issued in the same tick go out as one Multicall3 call.
    batch: { multicall: { batchSize: 8_192 } },
    transport: fallback(urls.map(rpc)),
  })
}

export type EnsReaderOptions = { rpcUrl?: string; client?: EnsTextClient }
export type AtBlock = { blockNumber?: bigint }

export type EnsReader = {
  blockNumber(): Promise<bigint>
  /** Raw text values (unset is null) of `keys` on `name`, all at one block. */
  readRecords(name: string, keys: readonly string[], options?: AtBlock): Promise<RecordRead>
  /** Full names listed in the namespace's `agent-index`. */
  listAgents(namespace: string, options?: AtBlock): Promise<string[]>
  resolveAgent(name: string, options?: AtBlock): Promise<ResolvedAgent>
  /** listAgents plus resolveAgent for each, at one block. */
  resolveNamespace(namespace: string, options?: AtBlock): Promise<ResolvedNamespace>
}

export function createEnsReader(options: EnsReaderOptions = {}): EnsReader {
  const client: EnsTextClient = options.client ?? createSepoliaClient(options.rpcUrl)

  const blockNumber = async () => {
    try {
      return await client.getBlockNumber()
    } catch (error) {
      throw readError('cannot read the Sepolia block number', error)
    }
  }

  /** Run `read` at one block; if the RPC pruned that block, run it again at the head. */
  async function pinned<T>(
    what: string,
    requested: bigint | undefined,
    read: (at: bigint | undefined) => Promise<T>,
  ): Promise<{ result: T; block: bigint; readAt: ReadAt }> {
    const block = requested ?? (await blockNumber())
    try {
      return { result: await read(block), block, readAt: 'block' }
    } catch (error) {
      if (!isMissingState(error)) throw readError(what, error)
    }
    try {
      return { result: await read(undefined), block, readAt: 'head' }
    } catch (error) {
      throw readError(what, error)
    }
  }

  const text = (name: string, key: string, at: bigint | undefined) =>
    client.getEnsText(at === undefined ? { name, key } : { name, key, blockNumber: at })

  const valuesAt = async (name: string, keys: readonly string[], at: bigint | undefined) => {
    const values = await Promise.all(keys.map((key) => text(name, key, at)))
    return Object.fromEntries(keys.map((key, i) => [key, values[i] ?? null]))
  }

  const labelsAt = async (namespace: string, at: bigint | undefined) => {
    const ns = namespaceName(namespace)
    return parseIndex(await text(ns, ens.indexKey, at)).map((label) => `${label}.${ns}`)
  }

  const readRecords: EnsReader['readRecords'] = async (
    name,
    keys,
    { blockNumber: requested } = {},
  ) => {
    const parsed = parseAgentName(name)
    const { result, block, readAt } = await pinned(`cannot read ${parsed.name}`, requested, (at) =>
      valuesAt(parsed.name, keys, at),
    )
    return { name: parsed.name, values: result, block, readAt }
  }

  return {
    blockNumber,
    readRecords,

    async listAgents(namespace, { blockNumber: requested } = {}) {
      assertNamespace(namespace)
      const { result } = await pinned(`cannot read the ${namespace} index`, requested, (at) =>
        labelsAt(namespace, at),
      )
      return result
    },

    async resolveAgent(name, options = {}) {
      return toAgent(await readRecords(name, agentKeys, options))
    },

    async resolveNamespace(namespace, { blockNumber: requested } = {}) {
      assertNamespace(namespace)
      const { result, block, readAt } = await pinned(
        `cannot read the ${namespace} namespace`,
        requested,
        async (at) => {
          const names = await labelsAt(namespace, at)
          return Promise.all(
            names.map(async (name) => ({ name, values: await valuesAt(name, agentKeys, at) })),
          )
        },
      )
      return {
        namespace,
        block,
        readAt,
        agents: result.map(({ name, values }) => toAgent({ name, values, block, readAt })),
      }
    },
  }
}

/** Same shape as the signer's `ResolveProvider`. */
export type ProviderResolution = {
  account: string
  status: AgentStatus
  block: number
}

export type ProviderResolverOptions = {
  /** Namespace whose names count as providers. Default `providers`. */
  namespace?: string
  /** Turn a read failure into the caller's own error type. */
  mapError?: (error: EnsReadError) => Error
}

/**
 * `resolve(name)` for the policy signer: null when the name is not a provider name or has no
 * valid `hedera.account`; otherwise the account, status and the block it was read at.
 * Read failures throw (an `EnsReadError`, or whatever `mapError` returns).
 */
export function providerResolver(
  reader: Pick<EnsReader, 'resolveAgent'>,
  options: ProviderResolverOptions = {},
): (name: string) => Promise<ProviderResolution | null> {
  const namespace = assertNamespace(options.namespace ?? 'providers')
  return async (name) => {
    let parsed: AgentName
    try {
      parsed = parseAgentName(name)
    } catch {
      return null
    }
    if (parsed.namespace !== namespace || parsed.label === null) return null
    let agent: ResolvedAgent
    try {
      agent = await reader.resolveAgent(parsed.name)
    } catch (error) {
      if (error instanceof EnsReadError && options.mapError) throw options.mapError(error)
      throw error
    }
    if (agent.account === null) return null
    return { account: agent.account, status: agent.status, block: Number(agent.block) }
  }
}
