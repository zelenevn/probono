import {
  createEnsReader,
  EnsReadError,
  type EnsReader,
  type EnsTextClient,
  PUBLIC_SEPOLIA_RPC,
  providerResolver,
} from '@probono/shared/ens'
import { BaseError, ContractFunctionRevertedError, createPublicClient, http } from 'viem'
import { sepolia } from 'viem/chains'
import {
  ProviderResolverError,
  providerDirectoryStandIn,
  type ResolveProvider,
} from './provider-resolver.ts'
import { LabResolverError, type ResolveLab } from './signed-open.ts'

export type NameSource = { source: 'ens'; rpcUrl: string | null } | { source: 'file'; path: string }

const RPC_TIMEOUT_MS = 10_000

const revertsMeaningUnset: ReadonlySet<string> = new Set([
  'ResolverNotFound',
  'ResolverNotContract',
])

export type StrictTextSource = {
  getBlockNumber(): Promise<bigint>
  getEnsText(args: {
    name: string
    key: string
    blockNumber?: bigint
    strict?: boolean
  }): Promise<string | null>
}

function revertName(error: unknown): string | undefined {
  if (!(error instanceof BaseError)) return undefined
  const revert = error.walk((cause) => cause instanceof ContractFunctionRevertedError)
  return revert instanceof ContractFunctionRevertedError ? revert.data?.errorName : undefined
}

export function strictEnsClient(client: StrictTextSource): EnsTextClient {
  return {
    getBlockNumber: () => client.getBlockNumber(),
    getEnsText: async (args) => {
      try {
        return await client.getEnsText({ ...args, strict: true })
      } catch (error) {
        if (revertsMeaningUnset.has(revertName(error) ?? '')) return null
        throw error
      }
    },
  }
}

export function sepoliaEnsReader(rpcUrl: string | null): EnsReader {
  const client = createPublicClient({
    chain: sepolia,
    batch: { multicall: true },
    transport: http(rpcUrl ?? PUBLIC_SEPOLIA_RPC, { timeout: RPC_TIMEOUT_MS, retryCount: 1 }),
  })
  return createEnsReader({ client: strictEnsClient(client) })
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
  if (names.rpcUrl) return 'ENS on Sepolia through the configured RPC'
  return `ENS on Sepolia through the public default RPC at ${new URL(PUBLIC_SEPOLIA_RPC).host}`
}

export function labResolver(reader: Pick<EnsReader, 'resolveAgent'>): ResolveLab {
  return async (name) => {
    try {
      const agent = await reader.resolveAgent(name)
      return { account: agent.account, status: agent.status }
    } catch (error) {
      if (error instanceof EnsReadError) {
        throw new LabResolverError(`ENS read failed: ${error.message}`, { cause: error })
      }
      throw error
    }
  }
}

export function labResolverForNames(names: NameSource): ResolveLab | null {
  return names.source === 'file' ? null : labResolver(sepoliaEnsReader(names.rpcUrl))
}
