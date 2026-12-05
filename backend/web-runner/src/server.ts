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
  healthy?: () => Promise<boolean>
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

function signedInAccount(request: IncomingMessage, sessions: Sessions): string | null {
  const match = /^Bearer ([A-Za-z0-9_-]+)$/.exec(request.headers.authorization ?? '')
  return sessions.accountOf(match?.[1])
}

const MAX_LOGGED_PATH = 200
const MAX_LOGGED_DETAIL = 300

function loggedPath(pathname: string): string {
  return pathname.replace(/[^\x21-\x7e]/g, '?').slice(0, MAX_LOGGED_PATH)
}

function loggedDetail(detail: string): string {
  return detail.replace(/[^\x20-\x7e]/g, '?').slice(0, MAX_LOGGED_DETAIL)
}

function refusalLine(
  request: IncomingMessage,
  pathname: string,
  failure: HttpError,
  error: unknown,
  sessions: Sessions,
): string {
  const account = signedInAccount(request, sessions) ?? 'none'
  const head = `refused ${request.method} ${loggedPath(pathname)} ${failure.status} ${failure.code} account ${account}`
  if (failure.status < 500 || grantPath.test(pathname)) return head
  const detail = failure.code === 'internal_error' ? errorMessage(error) : failure.message
  return `${head}: ${loggedDetail(detail)}`
}

export function sessionAccount(request: IncomingMessage, sessions: Sessions): string {
  const account = signedInAccount(request, sessions)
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

export function createRunnerServer(deps: RunnerDeps): Server {
  const log = deps.log ?? ((line: string) => console.error(line))
  return createServer((request, response) => {
    const { pathname } = new URL(request.url ?? '/', 'http://runner')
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
      ? Promise.resolve().then(async () => {
          allow(request, 'GET')
          if (deps.healthy && !(await deps.healthy())) {
            throw new HttpError(
              503,
              'database_unavailable',
              'the web runner database does not answer',
            )
          }
          return json(200, { status: 'ok' })
        })
      : route(request, pathname, deps)
    handled.then(
      (reply) => send(response, reply, cors),
      (error: unknown) => {
        const failure = asHttpError(error)
        log(refusalLine(request, pathname, failure, error, deps.sessions))
        send(response, json(failure.status, { error: failure.code, detail: failure.message }), cors)
      },
    )
  })
}
