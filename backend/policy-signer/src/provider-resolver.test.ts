import { writeFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { tempRegistryPath } from '../test/support/fakes.ts'
import { ENS_BLOCK } from '../test/support/payments.ts'
import { ProviderResolverError, providerDirectoryStandIn } from './provider-resolver.ts'

const directory = {
  block: ENS_BLOCK,
  providers: {
    'node-1.providers.probono.eth': { account: '0.0.11718303', status: 'active' },
    'node-2.providers.probono.eth': { account: '0.0.11718304', status: 'delisted' },
  },
}

function directoryFile(content: unknown): string {
  const path = tempRegistryPath('providers').replace(/grants\.json$/, 'providers.json')
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content))
  return path
}

describe('providerDirectoryStandIn', () => {
  it('resolves a listed name to its account, status and the block in the file', async () => {
    const resolve = providerDirectoryStandIn(directoryFile(directory))
    await expect(resolve('node-1.providers.probono.eth')).resolves.toEqual({
      account: '0.0.11718303',
      status: 'active',
      block: ENS_BLOCK,
    })
  })

  it('reports a delisted provider as delisted', async () => {
    const resolve = providerDirectoryStandIn(directoryFile(directory))
    await expect(resolve('node-2.providers.probono.eth')).resolves.toMatchObject({
      status: 'delisted',
    })
  })

  it.each(['paused', 'Delisted', 'removed'])('reads the status %s as unknown', async (status) => {
    const resolve = providerDirectoryStandIn(
      directoryFile({
        block: 1,
        providers: { 'a.providers.probono.eth': { account: '0.0.5', status } },
      }),
    )
    await expect(resolve('a.providers.probono.eth')).resolves.toMatchObject({ status: 'unknown' })
  })

  it('answers null for a name the directory does not list', async () => {
    const resolve = providerDirectoryStandIn(directoryFile(directory))
    await expect(resolve('node-9.providers.probono.eth')).resolves.toBeNull()
  })

  it('does not treat inherited object keys as names', async () => {
    const resolve = providerDirectoryStandIn(directoryFile(directory))
    await expect(resolve('constructor')).resolves.toBeNull()
  })

  it('answers null for a listed name outside the providers namespace, as ENS does', async () => {
    const resolve = providerDirectoryStandIn(
      directoryFile({
        block: 1,
        providers: {
          'node-1.labs.probono.eth': { account: '0.0.5', status: 'active' },
          'node-1.probono.eth': { account: '0.0.5', status: 'active' },
        },
      }),
    )
    await expect(resolve('node-1.labs.probono.eth')).resolves.toBeNull()
    await expect(resolve('node-1.probono.eth')).resolves.toBeNull()
  })

  it('does not read the file for a name outside the providers namespace', async () => {
    const resolve = providerDirectoryStandIn('/nonexistent/providers.json')
    await expect(resolve('lab.labs.probono.eth')).resolves.toBeNull()
  })

  it('reads the file again on every call', async () => {
    const path = directoryFile(directory)
    const resolve = providerDirectoryStandIn(path)
    writeFileSync(path, JSON.stringify({ ...directory, block: 7_200_000 }))
    await expect(resolve('node-1.providers.probono.eth')).resolves.toMatchObject({
      block: 7_200_000,
    })
  })

  it('fails when the file is missing', async () => {
    const resolve = providerDirectoryStandIn('/nonexistent/providers.json')
    await expect(resolve('node-1.providers.probono.eth')).rejects.toThrow(ProviderResolverError)
  })

  const broken: [string, unknown][] = [
    ['not JSON', '{'],
    ['no block', { providers: directory.providers }],
    ['a fractional block', { ...directory, block: 1.5 }],
    ['no providers', { block: 1 }],
    [
      'a provider without an account',
      { block: 1, providers: { 'a.providers.probono.eth': { status: 'active' } } },
    ],
    [
      'a provider with a bad account',
      { block: 1, providers: { 'a.providers.probono.eth': { account: '11', status: 'active' } } },
    ],
    [
      'a provider without a status',
      { block: 1, providers: { 'a.providers.probono.eth': { account: '0.0.5' } } },
    ],
  ]

  it.each(broken)('fails on a file with %s', async (_name, content) => {
    const resolve = providerDirectoryStandIn(directoryFile(content))
    await expect(resolve('a.providers.probono.eth')).rejects.toThrow(ProviderResolverError)
  })
})
