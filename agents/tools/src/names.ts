import { readFile } from 'node:fs/promises'
import { config, entityIdPattern } from '@probono/shared'
import { EnsReadError, PUBLIC_SEPOLIA_RPC } from '@probono/shared/ens'
import { configured } from './cli-support.ts'
import {
  agentIn,
  callableEndpoint,
  type EndpointRecords,
  ensNameResolver,
  isHttpUrl,
  sepoliaEnsReader,
} from './ens-names.ts'
import { ToolsError } from './errors.ts'
import { isRecord } from './patterns.ts'

export const NAME_DIRECTORY_ENV = 'PROBONO_NAME_DIRECTORY'
export const NAME_SOURCE_ENV = 'PROBONO_NAME_SOURCE'
export const SEPOLIA_RPC_ENV = 'SEPOLIA_RPC_URL'
const REQUEST_TOPIC_ENV = 'REQUEST_FEED_TOPIC_ID'
const RECEIPT_TOPIC_ENV = 'RECEIPT_LOG_TOPIC_ID'

export type Namespace = 'labs' | 'donors' | 'providers'

export type NameStatus = 'active' | 'delisted' | 'unknown'

export type ResolvedName = {
  account: string
  status: NameStatus
  endpoint?: string
  block?: number
}

export type NameResolver = (name: string, namespace: Namespace) => Promise<ResolvedName | null>

export type NameSource = { source: 'ens'; rpcUrl: string | null } | { source: 'file'; path: string }

type Env = Record<string, string | undefined>

function broken(path: string, detail: string): never {
  throw new ToolsError('resolver_failed', `name directory ${path}: ${detail}`)
}

async function readDirectory(path: string): Promise<Record<string, unknown>> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    throw new ToolsError('resolver_failed', `cannot read the name directory ${path}`, {
      cause: error,
    })
  }
  let document: unknown
  try {
    document = JSON.parse(text)
  } catch {
    return broken(path, 'not JSON')
  }
  if (!isRecord(document) || !isRecord(document.providers)) {
    return broken(path, 'expected an object with a providers object')
  }
  return document.providers
}

function statusOf(status: unknown): NameStatus {
  return status === 'active' || status === 'delisted' ? status : 'unknown'
}

const endpointProtocols: readonly (keyof EndpointRecords)[] = ['openai', 'http']

function endpointsOf(path: string, name: string, endpoints: unknown): EndpointRecords {
  if (endpoints === undefined) return {}
  if (!isRecord(endpoints)) return broken(path, `${name} has endpoints that are not an object`)
  const records: EndpointRecords = {}
  for (const [protocol, url] of Object.entries(endpoints)) {
    if (!endpointProtocols.some((known) => known === protocol)) {
      return broken(path, `${name} has an endpoint for ${protocol}; only openai and http are read`)
    }
    if (typeof url !== 'string' || !isHttpUrl(url)) {
      return broken(path, `${name} has a ${protocol} endpoint that is not an http(s) URL`)
    }
    records[protocol as keyof EndpointRecords] = url
  }
  return records
}

function readEntry(path: string, name: string, entry: unknown): ResolvedName {
  if (!isRecord(entry)) return broken(path, `${name} is not an object`)
  const { account, status, endpoint, endpoints } = entry
  if (endpoint !== undefined) {
    return broken(
      path,
      `${name} has endpoint; write endpoints.openai (a base URL) or endpoints.http`,
    )
  }
  if (typeof account !== 'string' || !entityIdPattern.test(account)) {
    return broken(path, `${name} has no valid account`)
  }
  if (typeof status !== 'string' || status.length === 0) {
    return broken(path, `${name} has no status`)
  }
  const url = callableEndpoint(endpointsOf(path, name, endpoints))
  return { account, status: statusOf(status), ...(url ? { endpoint: url } : {}) }
}

export function nameDirectoryStandIn(path: string): NameResolver {
  return async (name, namespace) => {
    const agent = agentIn(name, namespace)
    if (!agent) return null
    const names = await readDirectory(path)
    if (!Object.hasOwn(names, agent.name)) return null
    return readEntry(path, agent.name, names[agent.name])
  }
}

export const namespaceName = (namespace: Namespace): string => `${namespace}.${config.ens.parent}`

function invalid(detail: string): never {
  throw new ToolsError('config_invalid', detail)
}

function sepoliaRpcUrl(env: Env): string | null {
  const text = configured(env, SEPOLIA_RPC_ENV)
  if (text === undefined) return null
  let protocol: string
  try {
    protocol = new URL(text).protocol
  } catch {
    return invalid(`${SEPOLIA_RPC_ENV} is not a URL`)
  }
  if (protocol !== 'https:' && protocol !== 'http:') {
    return invalid(`${SEPOLIA_RPC_ENV} must be an http or https URL`)
  }
  return text
}

function sharedTopicsIn(env: Env): string[] {
  const shared: readonly string[] = [config.topics.requests.id, config.topics.receipts.id]
  const topics = [
    configured(env, REQUEST_TOPIC_ENV) ?? config.topics.requests.id,
    configured(env, RECEIPT_TOPIC_ENV) ?? config.topics.receipts.id,
  ]
  return topics.filter((topic) => shared.includes(topic))
}

function standInSource(env: Env): NameSource {
  const path = configured(env, NAME_DIRECTORY_ENV)
  if (!path) return invalid(`${NAME_SOURCE_ENV}=file needs ${NAME_DIRECTORY_ENV}`)
  const shared = sharedTopicsIn(env)
  if (shared.length > 0) {
    return invalid(
      `${NAME_SOURCE_ENV}=file is allowed on scratch topics only, but ${shared.join(' and ')} ` +
        `${shared.length > 1 ? 'are shared topics' : 'is a shared topic'}; set ${REQUEST_TOPIC_ENV} ` +
        `and ${RECEIPT_TOPIC_ENV} to your own topics, or read names from ENS`,
    )
  }
  return { source: 'file', path }
}

export function nameSourceFrom(env: Env): NameSource {
  const source = configured(env, NAME_SOURCE_ENV) ?? 'ens'
  if (source === 'file') return standInSource(env)
  if (source !== 'ens') return invalid(`${NAME_SOURCE_ENV} must be ens or file, got ${source}`)
  if (configured(env, NAME_DIRECTORY_ENV)) {
    return invalid(
      `${NAME_DIRECTORY_ENV} is set but names are read from ENS; set ${NAME_SOURCE_ENV}=file to use the stand-in, or unset it`,
    )
  }
  return { source: 'ens', rpcUrl: sepoliaRpcUrl(env) }
}

export function describeNames(names: NameSource): string {
  if (names.source === 'file') {
    return `the stand-in name directory ${names.path} (allowed on scratch topics only)`
  }
  if (names.rpcUrl) return 'ENS on Sepolia through the configured RPC'
  return `ENS on Sepolia through the public default RPC at ${new URL(PUBLIC_SEPOLIA_RPC).host}`
}

export function nameResolverFrom(env: Env): NameResolver {
  const names = nameSourceFrom(env)
  return names.source === 'file'
    ? nameDirectoryStandIn(names.path)
    : ensNameResolver(sepoliaEnsReader(names.rpcUrl))
}

export type ListedName = {
  name: string
  account: string | null
  status: NameStatus
  endpoint?: string
}

export async function listStandInNames(path: string, namespace: Namespace): Promise<ListedName[]> {
  const names = await readDirectory(path)
  return Object.keys(names)
    .filter((name) => agentIn(name, namespace) !== null)
    .map((name) => ({ name, ...readEntry(path, name, names[name]) }))
    .map(({ name, account, status, endpoint }) => ({
      name,
      account,
      status,
      ...(endpoint ? { endpoint } : {}),
    }))
}

async function listEnsNames(rpcUrl: string | null, namespace: Namespace): Promise<ListedName[]> {
  let agents: Awaited<ReturnType<ReturnType<typeof sepoliaEnsReader>['resolveNamespace']>>['agents']
  try {
    agents = (await sepoliaEnsReader(rpcUrl).resolveNamespace(namespace)).agents
  } catch (error) {
    if (error instanceof EnsReadError) {
      throw new ToolsError(
        'resolver_failed',
        `cannot list ${namespaceName(namespace)}: ${error.message}`,
        {
          cause: error,
        },
      )
    }
    throw error
  }
  return agents.map((agent) => {
    const endpoint = callableEndpoint(agent.endpoints as EndpointRecords)
    return {
      name: agent.name,
      account: agent.account,
      status: agent.status,
      ...(endpoint ? { endpoint } : {}),
    }
  })
}

export function nameListerFrom(env: Env): (namespace: Namespace) => Promise<ListedName[]> {
  const names = nameSourceFrom(env)
  return (namespace) =>
    names.source === 'file'
      ? listStandInNames(names.path, namespace)
      : listEnsNames(names.rpcUrl, namespace)
}
