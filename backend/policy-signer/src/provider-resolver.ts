import { readFile } from 'node:fs/promises'
import { entityIdPattern } from '@probono/shared'
import { EnsNameError, parseAgentName } from '@probono/shared/ens'
import { errorMessage } from './errors.ts'
import { isRecord } from './records.ts'

export type ProviderStatus = 'active' | 'delisted' | 'unknown'

export type ResolvedProvider = { account: string; status: ProviderStatus; block: number }

export type ResolveProvider = (name: string) => Promise<ResolvedProvider | null>

export class ProviderResolverError extends Error {
  override name = 'ProviderResolverError'
}

function broken(path: string, detail: string): never {
  throw new ProviderResolverError(`provider directory ${path}: ${detail}`)
}

async function readDirectory(path: string): Promise<Record<string, unknown>> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    throw new ProviderResolverError(
      `cannot read provider directory ${path}: ${errorMessage(error)}`,
    )
  }
  try {
    const document: unknown = JSON.parse(text)
    if (isRecord(document)) return document
  } catch {
    broken(path, 'not JSON')
  }
  return broken(path, 'not an object')
}

function knownStatus(status: string): ProviderStatus {
  return status === 'active' || status === 'delisted' ? status : 'unknown'
}

function readEntry(path: string, name: string, entry: unknown, block: number): ResolvedProvider {
  if (!isRecord(entry)) broken(path, `${name} is not an object`)
  const { account, status } = entry
  if (typeof account !== 'string' || !entityIdPattern.test(account)) {
    broken(path, `${name} has no valid account`)
  }
  if (typeof status !== 'string' || status.length === 0) broken(path, `${name} has no status`)
  return { account, status: knownStatus(status), block }
}

function providerNameOf(name: string): string | null {
  try {
    const parsed = parseAgentName(name)
    return parsed.namespace === 'providers' && parsed.label !== null ? parsed.name : null
  } catch (error) {
    if (error instanceof EnsNameError) return null
    throw error
  }
}

export function providerDirectoryStandIn(path: string): ResolveProvider {
  return async (name) => {
    const provider = providerNameOf(name)
    if (provider === null) return null
    const { block, providers } = await readDirectory(path)
    if (typeof block !== 'number' || !Number.isSafeInteger(block) || block < 0) {
      broken(path, 'block must be a whole block number')
    }
    if (!isRecord(providers)) broken(path, 'providers must be an object')
    if (!Object.hasOwn(providers, provider)) return null
    return readEntry(path, provider, providers[provider], block)
  }
}
