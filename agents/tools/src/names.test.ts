import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { ToolsError } from './errors.ts'
import { nameDirectoryStandIn, unconfiguredNameResolver } from './names.ts'

let path: string

beforeEach(async () => {
  path = join(await mkdtemp(join(tmpdir(), 'probono-names-')), 'names.json')
})

async function directory(document: unknown): Promise<void> {
  await writeFile(path, typeof document === 'string' ? document : JSON.stringify(document))
}

async function reasonOf(promise: Promise<unknown>): Promise<string> {
  const error = await promise.catch((caught: unknown) => caught)
  if (error instanceof ToolsError) return error.reason
  throw new Error(`expected a ToolsError, got ${String(error)}`)
}

describe('nameDirectoryStandIn', () => {
  it('reads a name in the signer directory format, with an optional endpoint', async () => {
    await directory({
      block: 7,
      providers: {
        'node-1.probono.eth': {
          account: '0.0.11718303',
          status: 'active',
          endpoint: 'http://127.0.0.1:8090/v1/inference',
        },
        'lab-a.probono.eth': { account: '0.0.4004', status: 'active' },
      },
    })
    const resolve = nameDirectoryStandIn(path)
    expect(await resolve('node-1.probono.eth')).toEqual({
      account: '0.0.11718303',
      status: 'active',
      endpoint: 'http://127.0.0.1:8090/v1/inference',
    })
    expect(await resolve('lab-a.probono.eth')).toEqual({ account: '0.0.4004', status: 'active' })
  })

  it('answers null for a name that is not in the directory', async () => {
    await directory({ block: 7, providers: {} })
    expect(await nameDirectoryStandIn(path)('nobody.probono.eth')).toBeNull()
  })

  it('reads statuses as written: anything but active or delisted is unknown', async () => {
    await directory({
      block: 7,
      providers: {
        'a.probono.eth': { account: '0.0.1', status: 'delisted' },
        'b.probono.eth': { account: '0.0.2', status: 'Active' },
      },
    })
    const resolve = nameDirectoryStandIn(path)
    expect((await resolve('a.probono.eth'))?.status).toBe('delisted')
    expect((await resolve('b.probono.eth'))?.status).toBe('unknown')
  })

  it.each([
    ['a missing file', null],
    ['text that is not JSON', '{'],
    ['no providers object', { block: 7 }],
    [
      'an entry without an account',
      { block: 7, providers: { 'a.probono.eth': { status: 'active' } } },
    ],
    [
      'an endpoint that is not http',
      {
        block: 7,
        providers: { 'a.probono.eth': { account: '0.0.1', status: 'active', endpoint: 'ftp://x' } },
      },
    ],
  ])('fails with resolver_failed on %s', async (_name, document) => {
    if (document !== null) await directory(document)
    expect(await reasonOf(nameDirectoryStandIn(path)('a.probono.eth'))).toBe('resolver_failed')
  })

  it('fails with resolver_failed when no directory is configured', async () => {
    expect(await reasonOf(unconfiguredNameResolver('a.probono.eth'))).toBe('resolver_failed')
  })
})
