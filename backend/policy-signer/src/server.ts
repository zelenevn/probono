import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { SimpleKeyType } from '@probono/shared'
import { MirrorNodeError } from '@probono/shared'
import { DatabaseError } from './database.ts'
import { errorMessage, OpeningBusyError } from './errors.ts'
import { grantIdPattern } from './grant-id.ts'
import {
  GrantListQueryError,
  type GrantPage,
  type PageQuery,
  parsePageQuery,
} from './grant-list.ts'
import type { GrantView } from './ledger.ts'
import {
  GrantNotRegisteredError,
  type OpenedGrant,
  OpenGrantError,
  type OpenGrantRefusal,
} from './open-grant.ts'
import { PaymentRequestError, type PaymentRequestRefusal } from './payment-request.ts'
import { DecisionNotPublishedError, type PaymentDesk } from './payments.ts'
import { LabResolverError, type LabSignatureHeaders } from './signed-open.ts'

export type ServerDeps = {
  policyKey: { type: SimpleKeyType; key: string }
  grantsToken: string
  openGrant: (body: unknown) => Promise<OpenedGrant>
  openSignedGrant: (body: unknown, headers: LabSignatureHeaders) => Promise<OpenedGrant>
  grantView: (grantId: string) => Promise<GrantView | null>
  listGrants: (query: PageQuery) => Promise<GrantPage>
  requestPayment: PaymentDesk
  databaseAnswers?: () => Promise<boolean>
  log?: (line: string) => void
}

const MAX_BODY_BYTES = 16 * 1024
export const SIGNATURE_HEADER = 'x-probono-signature'
export const LAB_KEY_HEADER = 'x-probono-lab-key'
export const LAB_SIGNATURE_HEADER = 'x-probono-lab-signature'

const openGrantStatus: Record<OpenGrantRefusal, number> = {
  invalid_request: 400,
  too_many_open_grants: 409,
  too_many_open_grants_for_lab: 409,
  too_many_grants_for_lab_today: 429,
  unauthorized: 401,
  names_not_from_ens: 403,
  lab_name_invalid: 400,
  lab_name_mismatch: 403,
  lab_delisted: 403,
  lab_key_not_on_account: 403,
  signature_invalid: 401,
  stale_request: 400,
  nonce_reused: 409,
}

const paymentRequestStatus: Record<PaymentRequestRefusal, number> = {
  invalid_request: 400,
  unauthorized: 401,
  stale_request: 400,
  request_id_reused: 409,
  too_many_requests: 429,
}

class HttpError extends Error {
  override name = 'HttpError'
  readonly status: number
  readonly code: string
  readonly extra: Record<string, string>

  constructor(status: number, code: string, detail: string, extra: Record<string, string> = {}) {
    super(detail)
    this.status = status
    this.code = code
    this.extra = extra
  }
}

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(body))
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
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
    throw new HttpError(400, 'invalid_json', 'the body is not JSON')
  }
}

function digest(text: string): Buffer {
  return createHash('sha256').update(text, 'utf8').digest()
}

function authorize(request: IncomingMessage, token: string): void {
  const match = /^Bearer (.+)$/i.exec(request.headers.authorization ?? '')
  const presented = match?.[1] ?? ''
  if (!timingSafeEqual(digest(presented), digest(token)) || presented.length === 0) {
    throw new HttpError(401, 'unauthorized', 'POST /grants needs the signer bearer token')
  }
}

function requireJson(request: IncomingMessage, pathname: string): void {
  const mediaType = (request.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase()
  if (mediaType !== 'application/json') {
    throw new HttpError(
      415,
      'unsupported_media_type',
      `POST ${pathname} accepts application/json only`,
    )
  }
}

function singleHeader(request: IncomingMessage, name: string): string | undefined {
  const value = request.headers[name]
  return Array.isArray(value) ? undefined : value
}

function signatureHeader(request: IncomingMessage): string | undefined {
  return singleHeader(request, SIGNATURE_HEADER)
}

function labSignatureHeaders(request: IncomingMessage): LabSignatureHeaders | null {
  if (request.headers.authorization !== undefined) return null
  const key = singleHeader(request, LAB_KEY_HEADER)
  const signature = singleHeader(request, LAB_SIGNATURE_HEADER)
  if (key === undefined && signature === undefined) return null
  return { key, signature }
}

function asHttpError(error: unknown): HttpError {
  if (error instanceof HttpError) return error
  if (error instanceof LabResolverError) {
    return new HttpError(502, 'ens_unavailable', error.message)
  }
  if (error instanceof OpenGrantError) {
    return new HttpError(openGrantStatus[error.reason], error.reason, error.message)
  }
  if (error instanceof PaymentRequestError) {
    return new HttpError(paymentRequestStatus[error.code], error.code, error.message)
  }
  if (error instanceof DecisionNotPublishedError) {
    return new HttpError(502, 'decision_not_published', error.message)
  }
  if (error instanceof GrantListQueryError) {
    return new HttpError(400, 'invalid_query', error.message)
  }
  if (error instanceof MirrorNodeError) {
    return new HttpError(502, 'mirror_unavailable', error.message)
  }
  if (error instanceof GrantNotRegisteredError) {
    return new HttpError(502, 'grant_not_registered', error.message, {
      grantId: error.grantId,
      accountId: error.accountId,
      transactionId: error.transactionId,
    })
  }
  if (error instanceof OpeningBusyError) {
    return new HttpError(503, 'opening_busy', error.message)
  }
  if (error instanceof DatabaseError) {
    return new HttpError(502, 'database_unavailable', 'the signer database failed; see its log')
  }
  return new HttpError(500, 'internal_error', 'the signer failed; see its log')
}

function allow(request: IncomingMessage, method: string): void {
  if (request.method !== method) {
    throw new HttpError(405, 'method_not_allowed', `${request.method} is not allowed here`)
  }
}

const publicPaths = /^\/(?:healthz|policy-key|grants|grants\/[^/]+)$/

function isPublicRead(request: IncomingMessage, pathname: string): boolean {
  if (!publicPaths.test(pathname)) return false
  if (request.method === 'GET') return true
  return request.method === 'OPTIONS' && request.headers['access-control-request-method'] === 'GET'
}

async function route(request: IncomingMessage, response: ServerResponse, deps: ServerDeps) {
  const { pathname, searchParams } = new URL(request.url ?? '/', 'http://signer')
  if (isPublicRead(request, pathname)) {
    response.setHeader('access-control-allow-origin', '*')
    if (request.method === 'OPTIONS') {
      response.writeHead(204, { 'access-control-allow-methods': 'GET' })
      return response.end()
    }
  }
  if (pathname === '/healthz') {
    allow(request, 'GET')
    if (deps.databaseAnswers && !(await deps.databaseAnswers())) {
      throw new HttpError(503, 'database_unavailable', 'the signer database does not answer')
    }
    return send(response, 200, { status: 'ok' })
  }
  if (pathname === '/policy-key') {
    allow(request, 'GET')
    return send(response, 200, deps.policyKey)
  }
  if (pathname === '/grants' && request.method === 'GET') {
    return send(response, 200, await deps.listGrants(parsePageQuery(searchParams)))
  }
  if (pathname === '/grants') {
    allow(request, 'POST')
    const signed = labSignatureHeaders(request)
    if (signed) {
      requireJson(request, pathname)
      return send(response, 201, await deps.openSignedGrant(await readJsonBody(request), signed))
    }
    authorize(request, deps.grantsToken)
    requireJson(request, pathname)
    return send(response, 201, await deps.openGrant(await readJsonBody(request)))
  }
  if (pathname === '/payments') {
    allow(request, 'POST')
    requireJson(request, pathname)
    const body = await readJsonBody(request)
    return send(response, 200, await deps.requestPayment(body, signatureHeader(request)))
  }
  const grant = /^\/grants\/([^/]+)$/.exec(pathname)
  if (grant) {
    allow(request, 'GET')
    const grantId = grant[1] ?? ''
    const view = grantIdPattern.test(grantId) ? await deps.grantView(grantId) : null
    if (!view) throw new HttpError(404, 'unknown_grant', `no grant ${grantId} was opened here`)
    return send(response, 200, view)
  }
  throw new HttpError(404, 'not_found', `nothing at ${pathname}`)
}

export function createSignerServer(deps: ServerDeps): Server {
  const log = deps.log ?? ((line: string) => console.error(line))
  return createServer((request, response) => {
    route(request, response, deps).catch((error: unknown) => {
      const failure = asHttpError(error)
      if (failure.status >= 500) {
        log(`${request.method} ${request.url} failed: ${errorMessage(error)}`)
      }
      send(response, failure.status, {
        error: failure.code,
        detail: failure.message,
        ...failure.extra,
      })
    })
  })
}
