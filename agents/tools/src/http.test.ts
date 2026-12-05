import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { sampleRequest } from '../test/support/fixtures.ts'
import { ToolsError } from './errors.ts'
import { lookupPayment } from './mirror.ts'
import { quoteProvider } from './quote.ts'

let server: Server | undefined

afterEach(async () => {
  await new Promise<void>((done) => (server ? server.close(() => done()) : done()))
  server = undefined
})

async function redirectingServer(): Promise<string> {
  server = createServer((_request, response) => {
    response.writeHead(307, { location: 'http://127.0.0.1:9/elsewhere' })
    response.end()
  })
  await new Promise<void>((ready) => server?.listen(0, '127.0.0.1', ready))
  const { port } = server.address() as AddressInfo
  return `http://127.0.0.1:${port}`
}

async function reasonOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    if (error instanceof ToolsError) return error.reason
    throw error
  }
  throw new Error('expected a ToolsError')
}

describe('redirects with the real fetch', () => {
  it('refuses a provider redirect as provider_error', async () => {
    const base = await redirectingServer()
    expect(await reasonOf(quoteProvider(`${base}/v1/inference`, sampleRequest))).toBe(
      'provider_error',
    )
  })

  it('refuses a Mirror Node redirect as mirror_error', async () => {
    const base = await redirectingServer()
    const expected = { payTo: '0.0.11718303', asset: '0.0.429274', amount: 1n }
    expect(
      await reasonOf(
        lookupPayment('0.0.7162784-1796375000-000000001', expected, { mirrorNodeUrl: base }),
      ),
    ).toBe('mirror_error')
  })
})
