import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  fallback,
  http,
  parseAbiItem,
} from 'viem'
import { sepolia } from 'viem/chains'
import { normalize } from 'viem/ens'
import { z } from 'zod'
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
export async function listLabels(
  registry: keyof typeof ENS_REGISTRIES,
  toBlock?: bigint,
): Promise<string[]> {
  const { address, fromBlock } = ENS_REGISTRIES[registry]
  const [registered, unregistered] = await Promise.all([
    sepoliaClient.getLogs({ address, event: labelRegistered, fromBlock, toBlock }),
    sepoliaClient.getLogs({ address, event: labelUnregistered, fromBlock, toBlock }),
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
 * VITE_PROVIDER_NAMES: optional comma-separated list of full provider names, for example
 * `open-models.providers.probono.eth,embed.providers.probono.eth`. When set, the directory
 * resolves exactly these names instead of discovering them from events. It lets the team list
 * real providers before name discovery on the operator resolver is settled. Like every VITE_*
 * value it ships in the public bundle.
 */
const configuredProviderNames = z
  .string()
  .optional()
  .transform((value) =>
    (value ?? '')
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean),
  )
  .pipe(
    z.array(
      z.string().regex(/^[^\s.]+(\.[^\s.]+)+$/, 'VITE_PROVIDER_NAMES must list full ENS names'),
    ),
  )
  .parse(import.meta.env.VITE_PROVIDER_NAMES)

/** Where the directory's names came from. */
export type ProviderNameSource = 'configured' | 'events' | 'sample'

/**
 * Provider names to show in the directory, as of `blockNumber`.
 *
 * OPEN ITEM (decision doc, ENS, "Still open with Nikolay"): under the single-resolver design,
 * provider names are records on one operator-held resolver, and its `TextChanged` events carry
 * only the node, not a readable name. Until the team settles how the directory recovers names,
 * this uses VITE_PROVIDER_NAMES when set, and otherwise the earlier `LabelRegistered` events of
 * the retired `providers` subregistry. Swap only this function when that is decided; the record
 * reads below stay the same.
 */
export async function discoverProviderNames(
  blockNumber: bigint,
): Promise<{ names: string[]; source: ProviderNameSource }> {
  if (configuredProviderNames.length > 0) {
    return { names: configuredProviderNames, source: 'configured' }
  }
  const labels = await listLabels('providers', blockNumber)
  return { names: labels.map((label) => `${label}.providers.${ENS_PARENT}`), source: 'events' }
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
  resolved: true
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

/** A name the Universal Resolver could not resolve (a revert, or a name ENS cannot normalise). */
export type ProviderUnresolved = { resolved: false; name: string; error: string }

export type ProviderEntry = ProviderRecords | ProviderUnresolved

const clean = (value: string | null) => {
  const trimmed = value?.trim()
  return trimmed ? trimmed : null
}

const parseStatus = (value: string | null): ProviderStatus => {
  const v = value?.toLowerCase()
  return v === 'active' || v === 'delisted' ? v : 'unknown'
}

/** An on-chain revert for this one name, as opposed to an RPC or transport failure. */
const revertOf = (err: unknown) =>
  err instanceof BaseError
    ? (err.walk((e) => e instanceof ContractFunctionRevertedError) as
        | ContractFunctionRevertedError
        | undefined)
    : undefined

/** The RPC has pruned the state at that block (publicnode keeps about the last 10,000 blocks). */
const isMissingState = (err: unknown) =>
  err instanceof BaseError &&
  /archive|pruned|missing trie|historical state|state .*not available/i.test(
    `${err.details} ${err.message}`,
  )

/**
 * Current records of one provider, read through the Universal Resolver. The eight reads are
 * issued in one tick, so the client sends them as one multicall. viem reads an absent record or
 * resolver as null. A revert for this name becomes `resolved: false`; RPC and transport failures
 * throw, so the whole read fails and Query keeps the last good directory.
 */
export async function readProvider(name: string, blockNumber?: bigint): Promise<ProviderEntry> {
  let normalized: string
  try {
    normalized = normalize(name)
  } catch {
    return { resolved: false, name, error: 'Not a valid ENS name.' }
  }
  let values: (string | null)[]
  try {
    values = await Promise.all(
      PROVIDER_KEYS.map((key) =>
        sepoliaClient.getEnsText({ name: normalized, key, blockNumber }).then(clean),
      ),
    )
  } catch (err) {
    const revert = revertOf(err)
    if (!revert) throw err
    return { resolved: false, name, error: revert.shortMessage }
  }
  const record = Object.fromEntries(PROVIDER_KEYS.map((key, i) => [key, values[i] ?? null]))
  const endpointKey = ENDPOINT_KEYS.find((key) => record[key])
  const protocol = endpointKey?.match(/\[(.+)\]$/)?.[1] ?? null
  return {
    resolved: true,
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
  providers: ProviderEntry[]
  /** Sepolia block the directory was read at, or null for sample data. */
  blockNumber: bigint | null
  /**
   * `block`: every record was read at `blockNumber`. `head`: the RPC no longer had that block's
   * state, so records were read at the moving chain head, first observed at `blockNumber`.
   */
  readAt: 'block' | 'head'
  source: ProviderNameSource
}

/** Every discovered provider with its records at one block, sorted by name. */
export async function listProviders(): Promise<ProviderDirectory> {
  const blockNumber = await sepoliaClient.getBlockNumber()
  const { names, source } = await discoverProviderNames(blockNumber)
  const readAll = (at?: bigint) => Promise.all(names.map((name) => readProvider(name, at)))
  let providers: ProviderEntry[]
  let readAt: ProviderDirectory['readAt'] = 'block'
  try {
    providers = await readAll(blockNumber)
  } catch (err) {
    if (!isMissingState(err)) throw err
    providers = await readAll()
    readAt = 'head'
  }
  providers.sort((a, b) => a.name.localeCompare(b.name))
  return { providers, blockNumber, readAt, source }
}
