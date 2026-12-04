import { readFile } from 'node:fs/promises'
import { entityIdPattern } from '@probono/shared'
import { ToolsError } from './errors.ts'

export const NAME_DIRECTORY_ENV = 'PROBONO_NAME_DIRECTORY'

export type NameStatus = 'active' | 'delisted' | 'unknown'

export type ResolvedName = { account: string; status: NameStatus; endpoint?: string }

export type NameResolver = (name: string) => Promise<ResolvedName | null>

type Entry = Record<string, unknown>

function isEntry(value: unknown): value is Entry {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function broken(path: string, detail: string): never {
  throw new ToolsError('resolver_failed', `name directory ${path}: ${detail}`)
}

async function readDirectory(path: string): Promise<Entry> {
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
  if (!isEntry(document) || !isEntry(document.providers)) {
    return broken(path, 'expected an object with a providers object')
  }
  return document.providers
}

function statusOf(status: unknown): NameStatus {
  return status === 'active' || status === 'delisted' ? status : 'unknown'
}

function endpointOf(path: string, name: string, endpoint: unknown): string | undefined {
  if (endpoint === undefined) return undefined
  if (typeof endpoint !== 'string' || !/^https?:\/\//.test(endpoint)) {
    return broken(path, `${name} has an endpoint that is not an http(s) URL`)
  }
  return endpoint
}

function readEntry(path: string, name: string, entry: unknown): ResolvedName {
  if (!isEntry(entry)) return broken(path, `${name} is not an object`)
  const { account, status, endpoint } = entry
  if (typeof account !== 'string' || !entityIdPattern.test(account)) {
    return broken(path, `${name} has no valid account`)
  }
  if (typeof status !== 'string' || status.length === 0) {
    return broken(path, `${name} has no status`)
  }
  const url = endpointOf(path, name, endpoint)
  return { account, status: statusOf(status), ...(url ? { endpoint: url } : {}) }
}

export function nameDirectoryStandIn(path: string): NameResolver {
  return async (name) => {
    const names = await readDirectory(path)
    if (!Object.hasOwn(names, name)) return null
    return readEntry(path, name, names[name])
  }
}

export const unconfiguredNameResolver: NameResolver = async () => {
  throw new ToolsError('resolver_failed', `no name directory is configured (${NAME_DIRECTORY_ENV})`)
}

export function nameResolverFrom(env: Record<string, string | undefined>): NameResolver {
  const path = env[NAME_DIRECTORY_ENV]
  return path ? nameDirectoryStandIn(path) : unconfiguredNameResolver
}
