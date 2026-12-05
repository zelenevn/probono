import {
  type AgentName,
  createEnsReader,
  EnsReadError,
  type EnsReader,
  PUBLIC_SEPOLIA_RPC,
  parseAgentName,
  type ResolvedAgent,
} from '@probono/shared/ens'
import { createPublicClient, http } from 'viem'
import { sepolia } from 'viem/chains'
import { ToolsError } from './errors.ts'
import type { NameResolver, Namespace, ResolvedName } from './names.ts'

const RPC_TIMEOUT_MS = 10_000

export function sepoliaEnsReader(rpcUrl: string | null): EnsReader {
  const client = createPublicClient({
    chain: sepolia,
    batch: { multicall: true },
    transport: http(rpcUrl ?? PUBLIC_SEPOLIA_RPC, { timeout: RPC_TIMEOUT_MS, retryCount: 1 }),
  })
  return createEnsReader({ client })
}

function agentIn(name: string, namespace: Namespace): AgentName | null {
  try {
    const parsed = parseAgentName(name)
    return parsed.namespace === namespace && parsed.label !== null ? parsed : null
  } catch {
    return null
  }
}

function httpEndpoint(url: string | null): string | null {
  if (url === null) return null
  try {
    const { protocol } = new URL(url)
    return protocol === 'https:' || protocol === 'http:' ? url : null
  } catch {
    return null
  }
}

function resolvedName(agent: ResolvedAgent & { account: string }): ResolvedName {
  const endpoint = httpEndpoint(agent.endpoint)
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
