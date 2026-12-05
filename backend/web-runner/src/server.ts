import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { CallDesk } from './calls.ts'
import { errorMessage, HttpError } from './errors.ts'
import type { GrantDesk } from './grants.ts'
import type { QuoteAnswer } from './quotes.ts'
import type { Sessions } from './sessions.ts'
import { isToolsError, toolsHttpError } from './tool-errors.ts'

export type RunnerDeps = {
  allowedOrigins: readonly string[]
  sessions: Sessions
  quote: (body: unknown) => Promise<QuoteAnswer>
  grants: GrantDesk
  calls: CallDesk
  log?: (line: string) => void
}

export type Reply = {
  status: number
  body: unknown
  contentType?: string
  headers?: Record<string, string>
}

const MAX_BODY_BYTES = 64 * 1024
const grantPath = /^\/grants\/(grant-[a-z0-9-]{1,34})\/(calls|report)$/
const PREFLIGHT_SECONDS = 600

function json(status: number, body: unknown): Reply {
  return { status, body }
}

function corsHeaders(
  request: IncomingMessage,
  publicRoute: boolean,
  deps: RunnerDeps,
): Record<string, string> {
  if (publicRoute) return { 'access-control-allow-origin': '*' }
  const origin = request.headers.origin
  if (origin && deps.allowedOrigins.includes(origin)) {
    return { 'access-control-allow-origin': origin, vary: 'Origin' }
  }
  return { vary: 'Origin' }
}

function send(response: ServerResponse, reply: Reply, cors: Record<string, string>): void {
  const contentType = reply.contentType ?? 'application/json; charset=utf-8'
  const payload =
    typeof reply.body === 'string' && reply.contentType ? reply.body : JSON.stringify(reply.body)
  response.writeHead(reply.status, {
    'content-type': contentType,
    'cache-control': 'no-store',
    ...cors,
    ...reply.headers,
  })
  response.end(payload)
}

async function readJsonBody(request: IncomingMessage, pathname: string): Promise<unknown> {
  const mediaType = (request.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase()
  if (mediaType !== 'application/json') {
    throw new HttpError(
      415,
      'unsupported_media_type',
      `POST ${pathname} accepts application/json only`,
    )
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size <= MAX_BODY_BYTES) chunks.push(chunk)
  }
  if (size > MAX_BODY_BYTES) {
    throw new HttpError(413, 'body_too_large', `the body is larger than ${MAX_BODY_BYTES} bytes`)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new HttpError(400, 'payload_invalid', 'the body is not JSON')
  }
}

function allow(request: IncomingMessage, method: string): void {
  if (request.method !== method) {
    throw new HttpError(405, 'method_not_allowed', `${request.method} is not allowed here`)
  }
}

export function sessionAccount(request: IncomingMessage, sessions: Sessions): string {
  const match = /^Bearer ([A-Za-z0-9_-]+)$/.exec(request.headers.authorization ?? '')
  const account = sessions.accountOf(match?.[1])
  if (!account) {
    throw new HttpError(401, 'unauthorized', 'sign in with POST /session and send its token')
  }
  return account
}

async function route(request: IncomingMessage, pathname: string, deps: RunnerDeps): Promise<Reply> {
  if (pathname === '/session') {
    allow(request, 'POST')
    return json(201, await deps.sessions.signIn(await readJsonBody(request, pathname)))
  }
  if (pathname === '/quotes') {
    allow(request, 'POST')
    sessionAccount(request, deps.sessions)
    return json(200, await deps.quote(await readJsonBody(request, pathname)))
  }
  if (pathname === '/grants' && request.method === 'GET') {
    return json(200, await deps.grants.list(sessionAccount(request, deps.sessions)))
  }
  if (pathname === '/grants') {
    allow(request, 'POST')
    const account = sessionAccount(request, deps.sessions)
    return json(201, await deps.grants.open(account, await readJsonBody(request, pathname)))
  }
  const nested = grantPath.exec(pathname)
  if (nested?.[1] && nested[2] === 'calls') {
    const grantId = nested[1]
    const account = sessionAccount(request, deps.sessions)
    if (request.method === 'GET') return json(200, await deps.calls.list(account, grantId))
    allow(request, 'POST')
    return json(201, await deps.calls.call(account, grantId, await readJsonBody(request, pathname)))
  }
  if (nested?.[1] && nested[2] === 'report') {
    allow(request, 'GET')
    const account = sessionAccount(request, deps.sessions)
    return {
      status: 200,
      body: await deps.calls.report(account, nested[1]),
      contentType: 'text/html; charset=utf-8',
      headers: {
        'content-security-policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'",
        'x-content-type-options': 'nosniff',
      },
    }
  }
  throw new HttpError(404, 'not_found', `nothing at ${pathname}`)
}

function asHttpError(error: unknown): HttpError {
  if (error instanceof HttpError) return error
  if (isToolsError(error)) return toolsHttpError(error)
  return new HttpError(500, 'internal_error', 'the web runner failed; see its log')
}

function preflight(cors: Record<string, string>): Reply {
  if (!('access-control-allow-origin' in cors))
    return { status: 204, body: '', contentType: 'text/plain' }
  return {
    status: 204,
    body: '',
    contentType: 'text/plain',
    headers: {
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': 'authorization, content-type',
      'access-control-max-age': String(PREFLIGHT_SECONDS),
    },
  }
}

function requestPath(request: IncomingMessage): string | null {
  try {
    return new URL(request.url ?? '/', 'http://runner').pathname
  } catch {
    return null
  }
}

function handle(
  request: IncomingMessage,
  response: ServerResponse,
  deps: RunnerDeps,
  log: (line: string) => void,
): void {
  const pathname = requestPath(request)
  if (pathname === null) {
    send(
      response,
      json(400, {
        error: 'invalid_request_target',
        detail: 'the request target is not a path this service can read',
      }),
      corsHeaders(request, false, deps),
    )
    return
  }
  const publicRoute = pathname === '/healthz'
  const cors = corsHeaders(request, publicRoute, deps)
  if (request.method === 'OPTIONS') {
    send(
      response,
      publicRoute ? { status: 204, body: '', contentType: 'text/plain' } : preflight(cors),
      cors,
    )
    return
  }
  const handled = publicRoute
    ? Promise.resolve().then(() => {
        allow(request, 'GET')
        return json(200, { status: 'ok' })
      })
    : route(request, pathname, deps)
  handled.then(
    (reply) => send(response, reply, cors),
    (error: unknown) => {
      const failure = asHttpError(error)
      if (failure.status >= 500 && failure.code === 'internal_error') {
        log(`${request.method} ${pathname} failed: ${errorMessage(error)}`)
      }
      send(response, json(failure.status, { error: failure.code, detail: failure.message }), cors)
    },
  )
}

export function createRunnerServer(deps: RunnerDeps): Server {
  const log = deps.log ?? ((line: string) => console.error(line))
  return createServer((request, response) => {
    try {
      handle(request, response, deps, log)
    } catch (error) {
      log(`${request.method} ${request.url} failed: ${errorMessage(error)}`)
      if (response.headersSent) {
        response.destroy()
        return
      }
      send(
        response,
        json(500, { error: 'internal_error', detail: 'the web runner failed; see its log' }),
        {},
      )
    }
  })
}
