import { entityIdPattern } from '@probono/shared'
import { ToolsError } from './errors.ts'
import { fetchWithTimeout, type HttpOptions, RequestFailedError } from './http.ts'

export const SIGNER_URL_ENV = 'POLICY_SIGNER_URL'
export const SIGNER_TOKEN_ENV = 'POLICY_SIGNER_TOKEN'
export const SIGNER_TIMEOUT_MS = 20_000
export const SIGNATURE_HEADER = 'x-probono-signature'

export type OpenedGrantAccount = { grantId: string; accountId: string; transactionId: string }

export type PolicyKeyAnswer = { type: string; key: string }

export type GrantStateView = {
  grantId: string
  account?: string
  state: string
  spendingAllowed?: boolean
  accepted?: string
  terms?: { budget: string } | null
  [field: string]: unknown
}

export type PaymentRequestBody = {
  requestId: string
  grantId: string
  provider: string
  model: string
  amount: string
  asset: string
  payTo: string
  feePayer: string
  requestedAt: number
}

export type PaymentDecision =
  | { approved: true; transactionId: string; transaction: string; lapsesAt: number }
  | { approved: false; reason: string }

export type SignerClient = {
  openGrant(labGrantKey: string, labAccountId: string): Promise<OpenedGrantAccount>
  grant(grantId: string): Promise<GrantStateView>
  policyKey(): Promise<PolicyKeyAnswer>
  requestPayment(body: PaymentRequestBody, signature: string): Promise<PaymentDecision>
}

export type SignerClientOptions = HttpOptions & { url: string; token?: string }

type Answer = Record<string, unknown>

const transactionIdForm = /^0\.0\.[1-9][0-9]*-[0-9]{1,19}-[0-9]{9}$/
const grantIdForm = /^[a-z0-9-]{4,40}$/
const anyText = /^[\s\S]+$/
const base64 = /^[A-Za-z0-9+/]+={0,2}$/

export class SignerAnswerError extends ToolsError {
  override name = 'SignerAnswerError'
  readonly status: number

  constructor(status: number, detail: string, options: { cause?: unknown } = {}) {
    super('signer_error', detail, options)
    this.status = status
  }
}

function signerError(detail: string): ToolsError {
  return new ToolsError('signer_error', detail)
}

function baseUrl(url: string): URL {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new ToolsError('config_invalid', `${SIGNER_URL_ENV} is not a URL`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ToolsError('config_invalid', `${SIGNER_URL_ENV} must be http or https`)
  }
  if (parsed.username || parsed.password) {
    throw new ToolsError('config_invalid', `${SIGNER_URL_ENV} must not carry credentials`)
  }
  return parsed
}

function isAnswer(value: unknown): value is Answer {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function readAnswer(response: Response, what: string): Promise<Answer> {
  let body: unknown
  try {
    body = await response.json()
  } catch (error) {
    throw new SignerAnswerError(
      response.status,
      `the signer's answer to ${what} is not JSON (HTTP ${response.status})`,
      { cause: error },
    )
  }
  if (!response.ok) {
    const code = isAnswer(body) && typeof body.error === 'string' ? body.error : 'error'
    const detail = isAnswer(body) && typeof body.detail === 'string' ? `: ${body.detail}` : ''
    throw new SignerAnswerError(
      response.status,
      `${what} answered ${response.status} ${code}${detail}`,
    )
  }
  if (!isAnswer(body)) throw signerError(`the signer's answer to ${what} is not an object`)
  return body
}

function text(answer: Answer, field: string, pattern: RegExp, what: string): string {
  const value = answer[field]
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw signerError(`the signer's answer to ${what} has no valid ${field}`)
  }
  return value
}

function decisionFrom(answer: Answer): PaymentDecision {
  const what = 'POST /payments'
  if (answer.approved === false) {
    return { approved: false, reason: text(answer, 'reason', anyText, what) }
  }
  const lapsesAt = answer.lapsesAt
  if (answer.approved !== true || typeof lapsesAt !== 'number' || !Number.isSafeInteger(lapsesAt)) {
    throw signerError(`the signer answered ${what} with a malformed decision`)
  }
  return {
    approved: true,
    transactionId: text(answer, 'transactionId', transactionIdForm, what),
    transaction: text(answer, 'transaction', base64, what),
    lapsesAt,
  }
}

export function signerClient(options: SignerClientOptions): SignerClient {
  const base = baseUrl(options.url)

  async function call(
    method: 'GET' | 'POST',
    path: string,
    headers: Record<string, string> = {},
    body?: unknown,
  ): Promise<Answer> {
    const what = `${method} ${path}`
    const init: RequestInit = {
      method,
      headers: {
        accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }
    let response: Response
    try {
      response = await fetchWithTimeout(new URL(path, base), init, options, SIGNER_TIMEOUT_MS)
    } catch (error) {
      if (error instanceof RequestFailedError) {
        throw new ToolsError('signer_unreachable', `${what}: ${error.message}`, { cause: error })
      }
      throw error
    }
    return readAnswer(response, what)
  }

  return {
    async openGrant(labGrantKey, labAccountId) {
      if (!options.token) {
        throw new ToolsError('config_invalid', `${SIGNER_TOKEN_ENV} is needed to open a grant`)
      }
      const what = 'POST /grants'
      const answer = await call(
        'POST',
        '/grants',
        { authorization: `Bearer ${options.token}` },
        { labGrantKey, labAccountId },
      )
      return {
        grantId: text(answer, 'grantId', grantIdForm, what),
        accountId: text(answer, 'accountId', entityIdPattern, what),
        transactionId: text(answer, 'transactionId', transactionIdForm, what),
      }
    },
    async grant(grantId) {
      const answer = await call('GET', `/grants/${encodeURIComponent(grantId)}`)
      if (typeof answer.state !== 'string') {
        throw signerError(`the signer's view of ${grantId} has no state`)
      }
      return answer as GrantStateView
    },
    async policyKey() {
      const answer = await call('GET', '/policy-key')
      return {
        type: text(answer, 'type', anyText, 'GET /policy-key'),
        key: text(answer, 'key', /^[0-9a-f]+$/, 'GET /policy-key'),
      }
    },
    async requestPayment(body, signature) {
      return decisionFrom(await call('POST', '/payments', { [SIGNATURE_HEADER]: signature }, body))
    },
  }
}
