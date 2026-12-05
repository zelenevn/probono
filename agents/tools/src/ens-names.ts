import {
  type AgentName,
  createEnsReader,
  EnsNameError,
  EnsReadError,
  type EnsReader,
  type EnsTextClient,
  PUBLIC_SEPOLIA_RPC,
  parseAgentName,
  type ResolvedAgent,
} from '@probono/shared/ens'
import { BaseError, ContractFunctionRevertedError, createPublicClient, http } from 'viem'
import { sepolia } from 'viem/chains'
import { ToolsError } from './errors.ts'
import type { NameResolver, Namespace, ResolvedName } from './names.ts'

const RPC_TIMEOUT_MS = 10_000
const CHAT_COMPLETIONS_PATH = '/chat/completions'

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

export function agentIn(name: string, namespace: Namespace): AgentName | null {
  try {
    const parsed = parseAgentName(name)
    return parsed.namespace === namespace && parsed.label !== null ? parsed : null
  } catch (error) {
    if (error instanceof EnsNameError) return null
    throw error
  }
}

export function isHttpUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url)
    return protocol === 'https:' || protocol === 'http:'
  } catch {
    return false
  }
}

export type EndpointRecords = { openai?: string; http?: string }

export function callableEndpoint(records: EndpointRecords): string | null {
  if (records.openai !== undefined) {
    if (!isHttpUrl(records.openai)) return null
    return `${records.openai.replace(/\/+$/, '')}${CHAT_COMPLETIONS_PATH}`
  }
  if (records.http !== undefined) return isHttpUrl(records.http) ? records.http : null
  return null
}

function resolvedName(agent: ResolvedAgent & { account: string }): ResolvedName {
  const endpoint = callableEndpoint(agent.endpoints)
  return {
    account: agent.account,
    status: agent.status,
    block: Number(agent.block),
    ...(endpoint ? { endpoint } : {}),
  }
}

export function ensNameResolver(reader: Pick<EnsReader, 'resolveAgent'>): NameResolver {
  return async (name, namespace) => {
    const parsed = agentIn(name, namespace)
    if (!parsed) return null
    let agent: ResolvedAgent
    try {
      agent = await reader.resolveAgent(parsed.name)
    } catch (error) {
      if (!(error instanceof EnsReadError)) throw error
      throw new ToolsError('resolver_failed', `ENS read failed for ${name}: ${error.message}`, {
        cause: error,
      })
    }
    return agent.account === null ? null : resolvedName({ ...agent, account: agent.account })
  }
}
