import { createPublicClient, fallback, http, parseAbiItem } from 'viem'
import { sepolia } from 'viem/chains'
import { normalize } from 'viem/ens'
import { env } from './env'

// ENSv2 namespace on Sepolia. See docs/decisions/2026-12-03-frontend-stack.md#ens.
export const ENS_PARENT = 'probono.eth'
export const ENS_REGISTRIES = {
  probono: { address: '0x17435fb8cf14c684178e30618f0df3235e80c873', fromBlock: 12265021n },
  labs: { address: '0x9abde800E56827B814efeb48E1F5B37b34C07A7A', fromBlock: 12265064n },
  providers: { address: '0x875DeBad90393db728783256Bd440b85676007fd', fromBlock: 12265073n },
} as const

const labelRegistered = parseAbiItem(
  'event LabelRegistered(uint256 indexed tokenId, bytes32 indexed labelHash, string label, address owner, uint64 expiry, address indexed sender)',
)
const labelUnregistered = parseAbiItem(
  'event LabelUnregistered(uint256 indexed tokenId, address indexed sender)',
)

// viem's default Sepolia RPC hangs on eth_getLogs, so name a keyless one that answers.
// publicnode requires an address on every getLogs call; ours always pass one.
const PUBLIC_SEPOLIA_RPC = 'https://ethereum-sepolia-rpc.publicnode.com'
const rpc = (url: string) => http(url, { timeout: 10_000, retryCount: 1 })

export const sepoliaClient = createPublicClient({
  chain: sepolia,
  // getEnsText calls made in the same tick are merged into one multicall. The batch size fits
  // one provider's eight Universal Resolver reads (about 500 bytes each) into a single call.
  batch: { multicall: { batchSize: 8_192 } },
  // Origin-restricted key first, keyless public RPC as the fallback.
  transport: fallback(
    env.sepoliaRpcUrl
      ? [rpc(env.sepoliaRpcUrl), rpc(PUBLIC_SEPOLIA_RPC)]
      : [rpc(PUBLIC_SEPOLIA_RPC)],
  ),
})

/** Current labels in a namespace: registered minus unregistered, read from ENSv2 events. */
export async function listLabels(registry: keyof typeof ENS_REGISTRIES): Promise<string[]> {
  const { address, fromBlock } = ENS_REGISTRIES[registry]
  const [registered, unregistered] = await Promise.all([
    sepoliaClient.getLogs({ address, event: labelRegistered, fromBlock }),
    sepoliaClient.getLogs({ address, event: labelUnregistered, fromBlock }),
  ])
  const removed = new Set(unregistered.map((log) => log.args.tokenId))
  const labels = new Map<bigint, string>()
  for (const log of registered) {
    const { tokenId, label } = log.args
    if (tokenId !== undefined && label && !removed.has(tokenId)) labels.set(tokenId, label)
  }
  return [...new Set(labels.values())].sort()
}

/**
 * Provider names to show in the directory.
 *
 * OPEN ITEM (decision doc, ENS, "Still open with Nikolay"): under the single-resolver design,
 * provider names are records on one operator-held resolver, and its `TextChanged` events carry
 * only the node, not a readable name. Until the team settles how the directory recovers names,
 * this keeps the earlier discovery from `LabelRegistered` events in the `providers` subregistry.
 * Swap only this function when that is decided; the record reads below stay the same.
 */
export async function discoverProviderNames(): Promise<string[]> {
  const labels = await listLabels('providers')
  return labels.map((label) => `${label}.providers.${ENS_PARENT}`)
}

/** ENSIP-26 endpoint keys, most specific first. The first one set wins. */
export const ENDPOINT_KEYS = [
  'agent-endpoint[openai]',
  'agent-endpoint[http]',
  'agent-endpoint',
] as const

/** Text records the directory reads for every provider. */
const PROVIDER_KEYS = [
  ...ENDPOINT_KEYS,
  'models',
  'hedera.account',
  'status',
  'status.reason',
  'agent-context',
] as const

export type ProviderStatus = 'active' | 'delisted' | 'unknown'

export type ProviderRecords = {
  name: string
  /** Endpoint URL and the protocol from its key (`openai`, `http`), or null for the plain key. */
  endpoint: { url: string; protocol: string | null } | null
  /** Model list or a link to the provider's model manifest, as published. */
  models: string | null
  hederaAccount: string | null
  /** `unknown` when `status` is missing or holds another value. */
  status: ProviderStatus
  statusReason: string | null
  context: string | null
}

const NO_RECORDS: ProviderRecords = {
  name: '',
  endpoint: null,
  models: null,
  hederaAccount: null,
  status: 'unknown',
  statusReason: null,
  context: null,
}

const clean = (value: string | null | undefined) => {
  const trimmed = value?.trim()
  return trimmed ? trimmed : null
}

const parseStatus = (value: string | null): ProviderStatus => {
  const v = value?.toLowerCase()
  return v === 'active' || v === 'delisted' ? v : 'unknown'
}

/**
 * Current records of one provider, read through the Universal Resolver. The eight reads are
 * issued in one tick, so the client sends them as one multicall. A record that is missing or
 * fails to resolve reads as null; the caller still sees the name.
 */
export async function readProvider(name: string): Promise<ProviderRecords> {
  let normalized: string
  try {
    normalized = normalize(name)
  } catch {
    // A label that fails ENS normalisation cannot resolve; show the name with no records.
    return { ...NO_RECORDS, name }
  }
  const values = await Promise.all(
    PROVIDER_KEYS.map((key) =>
      sepoliaClient
        .getEnsText({ name: normalized, key })
        .then(clean)
        .catch(() => null),
    ),
  )
  const record = Object.fromEntries(PROVIDER_KEYS.map((key, i) => [key, values[i] ?? null]))
  const endpointKey = ENDPOINT_KEYS.find((key) => record[key])
  const protocol = endpointKey?.match(/\[(.+)\]$/)?.[1] ?? null
  return {
    name,
    endpoint: endpointKey ? { url: record[endpointKey] as string, protocol } : null,
    models: record.models ?? null,
    hederaAccount: record['hedera.account'] ?? null,
    status: parseStatus(record.status ?? null),
    statusReason: record['status.reason'] ?? null,
    context: record['agent-context'] ?? null,
  }
}

export type ProviderDirectory = {
  providers: ProviderRecords[]
  /** Sepolia block the directory was read at, or null for sample data. */
  blockNumber: bigint | null
}

/** Every discovered provider with its current records, sorted by name. */
export async function listProviders(): Promise<ProviderDirectory> {
  const [names, blockNumber] = await Promise.all([
    discoverProviderNames(),
    sepoliaClient.getBlockNumber(),
  ])
  const providers = await Promise.all(names.map(readProvider))
  return { providers: providers.sort((a, b) => a.name.localeCompare(b.name)), blockNumber }
}
