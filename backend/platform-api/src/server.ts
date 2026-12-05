import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { type Answer, errorMessage, HttpError, parseJson, readBody } from './http.ts'
import { UpstreamError } from './upstream.ts'

export type Access = 'public' | 'signed' | 'admin'

export type RouteContext = {
  request: IncomingMessage
  url: URL
  params: string[]
  body: () => Promise<Buffer>
  json: () => Promise<unknown>
}

export type Route = {
  method: string
  pattern: RegExp
  access: Access
  maxBodyBytes?: number
  handle: (context: RouteContext) => Promise<Answer>
}

export type ServerDeps = {
  routes: Route[]
  allowedOrigins: string[]
  log?: (line: string) => void
}

const DEFAULT_MAX_BODY_BYTES = 64 * 1024
const ALLOWED_HEADERS =
  'content-type, authorization, x-probono-account, x-probono-public-key, x-probono-timestamp, x-probono-signature'

function corsHeaders(
  access: Access | undefined,
  origin: string | undefined,
  allowed: string[],
): Record<string, string> {
  if (access === 'public') return { 'access-control-allow-origin': '*' }
  if (access === 'signed' && origin !== undefined && allowed.includes(origin)) {
    return { 'access-control-allow-origin': origin, vary: 'Origin' }
  }
  return {}
}

function send(response: ServerResponse, answer: Answer, cors: Record<string, string>): void {
  const headers: Record<string, string> = { ...cors, ...answer.headers }
  if (answer.bytes !== undefined) {
    response.writeHead(answer.status, headers)
    response.end(answer.bytes)
    return
  }
  if (answer.body === undefined) {
    response.writeHead(answer.status, headers)
    response.end()
    return
  }
  response.writeHead(answer.status, {
    'content-type': 'application/json; charset=utf-8',
    ...headers,
  })
  response.end(JSON.stringify(answer.body))
}

function asHttpError(error: unknown): HttpError {
  if (error instanceof HttpError) return error
  if (error instanceof UpstreamError) return new HttpError(502, error.code, error.message)
  return new HttpError(500, 'internal_error', 'the platform API failed; see its log')
}

function preflight(request: IncomingMessage, matching: Route[], allowed: string[]): Answer {
  const wanted = request.headers['access-control-request-method']
  const route = matching.find((candidate) => candidate.method === wanted)
  const methods = matching.map((candidate) => candidate.method).join(', ')
  const cors = corsHeaders(route?.access, request.headers.origin, allowed)
  if (Object.keys(cors).length === 0) return { status: 204, headers: {} }
  return {
    status: 204,
    headers: {
      ...cors,
      'access-control-allow-methods': methods,
      'access-control-allow-headers': ALLOWED_HEADERS,
      'access-control-max-age': '600',
    },
  }
}

function requestUrl(request: IncomingMessage): URL | null {
  try {
    return new URL(request.url ?? '/', 'http://platform-api')
  } catch {
    return null
  }
}

function handle(
  request: IncomingMessage,
  response: ServerResponse,
  deps: ServerDeps,
  log: (line: string) => void,
): void {
  const url = requestUrl(request)
  if (url === null) {
    send(
      response,
      {
        status: 400,
        body: {
          error: 'invalid_request_target',
          detail: 'the request target is not a path this service can read',
        },
      },
      {},
    )
    return
  }
  const matching = deps.routes.filter((route) => route.pattern.test(url.pathname))
  const route = matching.find((candidate) => candidate.method === request.method)
  const cors = corsHeaders(route?.access, request.headers.origin, deps.allowedOrigins)
  const run = async (): Promise<Answer> => {
    if (matching.length === 0) {
      throw new HttpError(404, 'not_found', `nothing at ${url.pathname}`)
    }
    if (request.method === 'OPTIONS') return preflight(request, matching, deps.allowedOrigins)
    if (!route) {
      throw new HttpError(405, 'method_not_allowed', `${request.method} is not allowed here`)
    }
    const params = route.pattern.exec(url.pathname)?.slice(1) ?? []
    let body: Promise<Buffer> | undefined
    const readOnce = () => {
      body ??= readBody(request, route.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES)
      return body
    }
    return route.handle({
      request,
      url,
      params: params.map((param) => param ?? ''),
      body: readOnce,
      json: async () => parseJson(await readOnce()),
    })
  }
  run().then(
    (answer) => send(response, answer, answer.status === 204 && !route ? {} : cors),
    (error: unknown) => {
      const failure = asHttpError(error)
      if (failure.status >= 500) {
        log(`${request.method} ${url.pathname} failed: ${errorMessage(error)}`)
      }
      send(
        response,
        { status: failure.status, body: { error: failure.code, detail: failure.message } },
        cors,
      )
    },
  )
}

export function createPlatformServer(deps: ServerDeps): Server {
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
        {
          status: 500,
          body: { error: 'internal_error', detail: 'the platform API failed; see its log' },
        },
        {},
      )
    }
  })
}
