import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { config, reqHash, toMirrorTxId } from '@probono/shared'
import { decodePaymentSignatureHeader } from '@x402/core/http'
import {
  type HTTPAdapter,
  HTTPFacilitatorClient,
  x402HTTPResourceServer,
  x402ResourceServer,
} from '@x402/core/server'
import { ExactHederaScheme } from '@x402/hedera/exact/server'
import { lookupPayment } from '../../src/mirror.ts'
import { describePayment } from '../../src/payer.ts'

export type Fault = 'drop' | 'fail'

export type TestProviderOptions = {
  payTo: string
  amount: bigint
  port?: number
  faultsAfterSettlement?: Fault[]
  log?: (line: string) => void
}

export type TestProvider = {
  url: string
  paidRequests: string[]
  settlements: string[]
  close: () => Promise<void>
}

const PATH = '/v1/inference'
const MIRROR_WAIT_MS = 60_000

function adapterFor(request: IncomingMessage, url: URL): HTTPAdapter {
  return {
    getHeader: (name) => {
      const value = request.headers[name.toLowerCase()]
      return Array.isArray(value) ? value[0] : value
    },
    getMethod: () => request.method ?? 'POST',
    getPath: () => url.pathname,
    getUrl: () => url.toString(),
    getAcceptHeader: () => request.headers.accept ?? '',
    getUserAgent: () => request.headers['user-agent'] ?? '',
  }
}

function send(
  response: ServerResponse,
  status: number,
  headers: Record<string, string>,
  body: unknown,
) {
  response.writeHead(status, { 'content-type': 'application/json', ...headers })
  response.end(typeof body === 'string' ? body : JSON.stringify(body ?? {}))
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

function transactionIdOf(header: string | undefined): string | undefined {
  if (!header) return undefined
  try {
    const transaction = decodePaymentSignatureHeader(header).payload.transaction
    if (typeof transaction !== 'string') return undefined
    return describePayment(Buffer.from(transaction, 'base64')).transactionId
  } catch {
    return undefined
  }
}

function completion(request: unknown) {
  const content = `stub answer for ${reqHash(request).slice(0, 16)}`
  return {
    id: 'chatcmpl-probono-test',
    object: 'chat.completion',
    model: 'stub-model',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 9, completion_tokens: 6, total_tokens: 15 },
  }
}

async function waitForSuccess(transactionId: string, payTo: string, amount: bigint) {
  const deadline = Date.now() + MIRROR_WAIT_MS
  const expected = { payTo, asset: config.usdc.tokenId, amount }
  while (Date.now() < deadline) {
    const status = await lookupPayment(transactionId, expected).catch(
      () => ({ found: false }) as const,
    )
    if (status.found) return status.result
    await new Promise((done) => setTimeout(done, 1_000))
  }
  return 'NOT_FOUND'
}

export async function startTestProvider(options: TestProviderOptions): Promise<TestProvider> {
  const log = options.log ?? (() => {})
  const faults = [...(options.faultsAfterSettlement ?? [])]
  const resourceServer = new x402ResourceServer(
    new HTTPFacilitatorClient({ url: config.facilitator.url }),
  )
  resourceServer.register('hedera:testnet', new ExactHederaScheme())
  const httpServer = new x402HTTPResourceServer(resourceServer, {
    [`POST ${PATH}`]: {
      accepts: {
        scheme: 'exact',
        network: 'hedera:testnet',
        payTo: options.payTo,
        price: { amount: options.amount.toString(), asset: config.usdc.tokenId },
        maxTimeoutSeconds: 60,
      },
      description: 'Probono test inference',
      mimeType: 'application/json',
    },
  })
  await httpServer.initialize()

  const paidRequests: string[] = []
  const settlements: string[] = []
  const answered = new Set<string>()

  async function serveAnswer(
    response: ServerResponse,
    transactionId: string,
    body: unknown,
    headers: Record<string, string>,
  ) {
    answered.add(transactionId)
    const fault = faults.shift()
    if (fault === 'drop') {
      log(`drop connection after settling ${transactionId}`)
      response.socket?.destroy()
      return
    }
    if (fault === 'fail') {
      log(`fail after settling ${transactionId}`)
      send(response, 500, {}, { error: 'simulated model failure' })
      return
    }
    send(response, 200, headers, completion(body))
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const url = new URL(request.url ?? '/', `http://${request.headers.host}`)
    if (request.method !== 'POST' || url.pathname !== PATH) {
      send(response, 404, {}, { error: 'not found' })
      return
    }
    const text = await readBody(request)
    let body: unknown
    try {
      body = JSON.parse(text)
      reqHash(body)
    } catch {
      send(response, 400, {}, { error: 'not a canonical inference request' })
      return
    }
    const adapter = adapterFor(request, url)
    const transactionId = transactionIdOf(adapter.getHeader('PAYMENT-SIGNATURE'))
    if (transactionId) paidRequests.push(transactionId)
    if (transactionId && answered.has(transactionId)) {
      log(`retry for settled ${transactionId}, no new charge`)
      await serveAnswer(response, transactionId, body, {})
      return
    }
    const context = { adapter, path: url.pathname, method: 'POST' }
    const result = await httpServer.processHTTPRequest(context)
    if (result.type === 'no-payment-required') {
      send(response, 500, {}, { error: 'route is not protected' })
      return
    }
    if (result.type === 'payment-error') {
      const { status, headers, body: errorBody } = result.response
      send(response, status, headers, errorBody)
      return
    }
    const settlement = await httpServer.processSettlement(
      result.paymentPayload,
      result.paymentRequirements,
      result.declaredExtensions,
      { request: context },
    )
    if (!settlement.success) {
      const { status, headers, body: errorBody } = settlement.response
      log(`settlement failed: ${JSON.stringify(errorBody)}`)
      send(response, status, headers, errorBody)
      return
    }
    const settled = settlement.transaction.includes('@')
      ? toMirrorTxId(settlement.transaction)
      : settlement.transaction
    settlements.push(settled)
    const mirrorResult = await waitForSuccess(settled, options.payTo, options.amount)
    log(`settled ${settled}, Mirror Node ${mirrorResult}`)
    if (mirrorResult !== 'SUCCESS') {
      send(response, 502, {}, { error: `payment not confirmed: ${mirrorResult}` })
      return
    }
    await serveAnswer(response, settled, body, settlement.headers)
  }

  const server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      log(`handler error: ${String(error)}`)
      if (!response.headersSent) send(response, 500, {}, { error: 'internal error' })
    })
  })
  await new Promise<void>((ready) => server.listen(options.port ?? 0, '127.0.0.1', ready))
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}${PATH}`,
    paidRequests,
    settlements,
    close: () =>
      new Promise((done) => {
        server.closeAllConnections()
        server.close(() => done())
      }),
  }
}
