import { createPublicClient, fallback, http, parseAbiItem } from 'viem'
import { sepolia } from 'viem/chains'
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
  batch: { multicall: true },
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

export type ProviderRecords = {
  name: string
  hederaAccount: string | null
  models: string | null
  context: string | null
}

export async function readProvider(name: string): Promise<ProviderRecords> {
  const text = (key: string) => sepoliaClient.getEnsText({ name, key }).catch(() => null)
  const [hederaAccount, models, context] = await Promise.all([
    text('hedera.account'),
    text('models'),
    text('agent-context'),
  ])
  return { name, hederaAccount, models, context }
}

export async function listProviders(): Promise<ProviderRecords[]> {
  const labels = await listLabels('providers')
  return Promise.all(labels.map((label) => readProvider(`${label}.providers.${ENS_PARENT}`)))
}
