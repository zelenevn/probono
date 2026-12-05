import {
  createEnsReader,
  type EnsReader,
  PUBLIC_SEPOLIA_RPC,
  providerResolver,
} from '@probono/shared/ens'
import { createPublicClient, http } from 'viem'
import { sepolia } from 'viem/chains'
import {
  ProviderResolverError,
  providerDirectoryStandIn,
  type ResolveProvider,
} from './provider-resolver.ts'

export type NameSource = { source: 'ens'; rpcUrl: string | null } | { source: 'file'; path: string }

const RPC_TIMEOUT_MS = 10_000

export function sepoliaEnsReader(rpcUrl: string | null): EnsReader {
  const client = createPublicClient({
    chain: sepolia,
    batch: { multicall: true },
    transport: http(rpcUrl ?? PUBLIC_SEPOLIA_RPC, { timeout: RPC_TIMEOUT_MS, retryCount: 1 }),
  })
  return createEnsReader({ client })
}

export function ensProviderResolver(reader: Pick<EnsReader, 'resolveAgent'>): ResolveProvider {
  return providerResolver(reader, {
    mapError: (error) =>
      new ProviderResolverError(`ENS read failed: ${error.message}`, { cause: error }),
  })
}

export function resolverForNames(names: NameSource): ResolveProvider {
  return names.source === 'file'
    ? providerDirectoryStandIn(names.path)
    : ensProviderResolver(sepoliaEnsReader(names.rpcUrl))
}

export function describeNames(names: NameSource): string {
  if (names.source === 'file') {
    return `the stand-in provider directory ${names.path} (allowed on scratch topics only)`
  }
  const host = new URL(names.rpcUrl ?? PUBLIC_SEPOLIA_RPC).host
  const which = names.rpcUrl ? 'the configured RPC' : 'the public default RPC'
  return `ENS on Sepolia through ${which} at ${host}`
}
