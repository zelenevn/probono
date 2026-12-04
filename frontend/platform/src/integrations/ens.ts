import { BaseError, ContractFunctionRevertedError, createPublicClient, fallback, http } from 'viem'
import { sepolia } from 'viem/chains'
import { normalize } from 'viem/ens'
import { z } from 'zod'
import { env } from './env'

// ENSv2 namespace on Sepolia. See docs/decisions/2026-12-03-frontend-stack.md#ens.
export const ENS_PARENT = 'probono.eth'
/** Parent of the provider names, and the record that lists their labels (decision 0002). */
export const PROVIDERS_PARENT = `providers.${ENS_PARENT}`
export const AGENT_INDEX_KEY = 'agent-index'

// viem's default Sepolia RPC hangs on eth_getLogs, so name a keyless one that answers.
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

/**
 * VITE_PROVIDER_NAMES: optional comma-separated list of full provider names, for example
 * `open-models.providers.probono.eth,embed.providers.probono.eth`. When set, the directory
 * resolves exactly these names instead of reading the `agent-index` record. Useful for a
 * preview that should show names not yet admitted. Like every VITE_* value it ships in the
 * public bundle.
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
export type ProviderNameSource = 'configured' | 'index' | 'sample'

/**
 * Provider names to show in the directory, as of `blockNumber`.
 *
 * The operator's registrar keeps the comma-separated provider labels in the `agent-index` text
 * record of providers.probono.eth (docs/decisions/0002-ens-v2-records.md): resolver record events
 * carry no readable name. The record is read through the Universal Resolver like any other, so
 * no registry or resolver address appears in code.
 */
export async function discoverProviderNames(
  blockNumber?: bigint,
): Promise<{ names: string[]; source: ProviderNameSource }> {
  if (configuredProviderNames.length > 0) {
    return { names: configuredProviderNames, source: 'configured' }
  }
  const index = await sepoliaClient.getEnsText({
    name: normalize(PROVIDERS_PARENT),
    key: AGENT_INDEX_KEY,
    blockNumber,
  })
  const labels = [
    ...new Set(
      (index ?? '')
        .split(',')
        .map((label) => label.trim())
        .filter(Boolean),
    ),
  ]
  return { names: labels.map((label) => `${label}.${PROVIDERS_PARENT}`), source: 'index' }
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
  const readAll = async (at?: bigint) => {
    const { names, source } = await discoverProviderNames(at)
    return { source, providers: await Promise.all(names.map((name) => readProvider(name, at))) }
  }
  let result: Awaited<ReturnType<typeof readAll>>
  let readAt: ProviderDirectory['readAt'] = 'block'
  try {
    result = await readAll(blockNumber)
  } catch (err) {
    if (!isMissingState(err)) throw err
    result = await readAll()
    readAt = 'head'
  }
  const { providers, source } = result
  providers.sort((a, b) => a.name.localeCompare(b.name))
  return { providers, blockNumber, readAt, source }
}

export type AccountRecords = {
  /** hedera.account per name; null when the name does not resolve or has no such record. */
  accounts: Map<string, string | null>
  blockNumber: bigint
  readAt: 'block' | 'head'
}

/**
 * The `hedera.account` record of each name, all read at one block through the Universal Resolver
 * (one multicall). Used to check who wrote an HCS message: a lab's request counts only if its
 * payer is the account in the lab's name. A revert or an unnormalisable name reads as null; RPC
 * failures throw.
 */
export async function readHederaAccounts(names: string[]): Promise<AccountRecords> {
  const blockNumber = await sepoliaClient.getBlockNumber()
  const readOne = async (name: string, at?: bigint): Promise<string | null> => {
    let normalized: string
    try {
      normalized = normalize(name)
    } catch {
      return null
    }
    try {
      return clean(
        await sepoliaClient.getEnsText({
          name: normalized,
          key: 'hedera.account',
          blockNumber: at,
        }),
      )
    } catch (err) {
      if (revertOf(err)) return null
      throw err
    }
  }
  const readAll = async (at?: bigint) =>
    new Map(await Promise.all(names.map(async (n) => [n, await readOne(n, at)] as const)))
  try {
    return { accounts: await readAll(blockNumber), blockNumber, readAt: 'block' }
  } catch (err) {
    if (!isMissingState(err)) throw err
    return { accounts: await readAll(), blockNumber, readAt: 'head' }
  }
}
