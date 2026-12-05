import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { ToolsError } from './errors.ts'
import { nameDirectoryStandIn } from './names.ts'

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
  const NODE = 'node-1.providers.probono.eth'
  const LAB = 'lab-a.labs.probono.eth'

  it('reads a provider and a lab, each in its own namespace', async () => {
    await directory({
      block: 7,
      providers: {
        [NODE]: {
          account: '0.0.11718303',
          status: 'active',
          endpoints: { http: 'http://127.0.0.1:8090/v1/inference' },
        },
        [LAB]: { account: '0.0.4004', status: 'active' },
      },
    })
    const resolve = nameDirectoryStandIn(path)
    expect(await resolve(NODE, 'providers')).toEqual({
      account: '0.0.11718303',
      status: 'active',
      endpoint: 'http://127.0.0.1:8090/v1/inference',
    })
    expect(await resolve(LAB, 'labs')).toEqual({ account: '0.0.4004', status: 'active' })
  })

  it('answers null for a listed name asked for under another namespace, as ENS does', async () => {
    await directory({
      block: 7,
      providers: {
        [NODE]: { account: '0.0.1', status: 'active' },
        [LAB]: { account: '0.0.2', status: 'active' },
        'node-1.probono.eth': { account: '0.0.3', status: 'active' },
      },
    })
    const resolve = nameDirectoryStandIn(path)
    expect(await resolve(NODE, 'labs')).toBeNull()
    expect(await resolve(LAB, 'providers')).toBeNull()
    expect(await resolve('node-1.probono.eth', 'providers')).toBeNull()
  })

  it('does not read the file for a name outside the namespace asked for', async () => {
    expect(await nameDirectoryStandIn('/nonexistent/names.json')(LAB, 'providers')).toBeNull()
  })

  it.each([
    [
      'an openai base URL at /chat/completions',
      { openai: 'http://127.0.0.1:8083/v1' },
      'http://127.0.0.1:8083/v1/chat/completions',
    ],
    [
      'an openai base URL with a trailing slash',
      { openai: 'http://127.0.0.1:8083/v1/' },
      'http://127.0.0.1:8083/v1/chat/completions',
    ],
    [
      'an http endpoint as written',
      { http: 'http://127.0.0.1:8090/infer' },
      'http://127.0.0.1:8090/infer',
    ],
    [
      'openai when both are set',
      { openai: 'http://127.0.0.1:8083/v1', http: 'http://127.0.0.1:8090/infer' },
      'http://127.0.0.1:8083/v1/chat/completions',
    ],
  ])('calls %s', async (_case, endpoints, expected) => {
    await directory({
      block: 7,
      providers: { [NODE]: { account: '0.0.1', status: 'active', endpoints } },
    })
    expect(await nameDirectoryStandIn(path)(NODE, 'providers')).toMatchObject({
      endpoint: expected,
    })
  })

  it('answers null for a name that is not in the directory', async () => {
    await directory({ block: 7, providers: {} })
    expect(await nameDirectoryStandIn(path)('nobody.providers.probono.eth', 'providers')).toBeNull()
  })

  it('reads statuses as written: anything but active or delisted is unknown', async () => {
    await directory({
      block: 7,
      providers: {
        'a.providers.probono.eth': { account: '0.0.1', status: 'delisted' },
        'b.providers.probono.eth': { account: '0.0.2', status: 'Active' },
      },
    })
    const resolve = nameDirectoryStandIn(path)
    expect((await resolve('a.providers.probono.eth', 'providers'))?.status).toBe('delisted')
    expect((await resolve('b.providers.probono.eth', 'providers'))?.status).toBe('unknown')
  })

  const entry = (fields: Record<string, unknown>) => ({
    block: 7,
    providers: { 'a.providers.probono.eth': { account: '0.0.1', status: 'active', ...fields } },
  })

  it.each([
    ['a missing file', null],
    ['text that is not JSON', '{'],
    ['no providers object', { block: 7 }],
    [
      'an entry without an account',
      { block: 7, providers: { 'a.providers.probono.eth': { status: 'active' } } },
    ],
    ['an endpoint that is not http', entry({ endpoints: { http: 'ftp://x' } })],
    ['an openai base that is not http', entry({ endpoints: { openai: 'not a url' } })],
    ['an unknown endpoint protocol', entry({ endpoints: { grpc: 'http://x' } })],
    [
      'the old single endpoint field',
      entry({ endpoint: 'http://127.0.0.1:8083/v1/chat/completions' }),
    ],
  ])('fails with resolver_failed on %s', async (_name, document) => {
    if (document !== null) await directory(document)
    expect(await reasonOf(nameDirectoryStandIn(path)('a.providers.probono.eth', 'providers'))).toBe(
      'resolver_failed',
    )
  })
})
