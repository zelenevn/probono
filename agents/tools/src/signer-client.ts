import { randomBytes } from 'node:crypto'
import { canonicalBytes, entityIdPattern } from '@probono/shared'
import { ToolsError, type ToolsReasonCode } from './errors.ts'
import { fetchWithTimeout, type HttpOptions, RequestFailedError } from './http.ts'
import { amountPattern, isOneOf, isRecord, transactionIdPattern } from './patterns.ts'

export const SIGNER_URL_ENV = 'POLICY_SIGNER_URL'
export const SIGNER_TOKEN_ENV = 'POLICY_SIGNER_TOKEN'
export const SIGNER_TIMEOUT_MS = 20_000
export const SIGNATURE_HEADER = 'x-probono-signature'
export const LAB_KEY_HEADER = 'x-probono-lab-key'
export const LAB_SIGNATURE_HEADER = 'x-probono-lab-signature'

export type LabSigner = {
  labName: string
  publicKey: string
  sign: (bytes: Uint8Array) => Uint8Array | Promise<Uint8Array>
}

export type OpenedGrantAccount = { grantId: string; accountId: string; transactionId: string }

export type PolicyKeyAnswer = { type: string; key: string }

export const grantStates = ['awaiting_request', 'open', 'active', 'expired', 'closed'] as const

export type GrantState = (typeof grantStates)[number]

export type GrantTermsView = { budget: bigint; fundBy: number; spendBy: number }

export type GrantView = {
  grantId: string
  account: string
  state: GrantState
  accepted: bigint
  spent: bigint
  terms: GrantTermsView | null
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
  openGrant(labGrantKey: string, labAccountId: string, lab?: LabSigner): Promise<OpenedGrantAccount>
  grant(grantId: string): Promise<GrantView>
  policyKey(): Promise<PolicyKeyAnswer>
  requestPayment(body: PaymentRequestBody, signature: string): Promise<PaymentDecision>
}

export type SignerClientOptions = HttpOptions & {
  url: string
  token?: string
  now?: () => number
  nonce?: () => string
}

type Answer = Record<string, unknown>

const grantIdForm = /^[a-z0-9-]{4,40}$/
const anyText = /^[\s\S]+$/
const base64 = /^[A-Za-z0-9+/]+={0,2}$/

export const passedThroughCodes = [
  'lab_delisted',
  'lab_name_mismatch',
  'lab_name_invalid',
  'lab_key_not_on_account',
  'names_not_from_ens',
  'ens_unavailable',
  'too_many_open_grants',
  'too_many_open_grants_for_lab',
  'too_many_grants_for_lab_today',
] as const satisfies readonly ToolsReasonCode[]

export class SignerAnswerError extends ToolsError {
  override name = 'SignerAnswerError'
  readonly status: number

  constructor(
    status: number,
    detail: string,
    options: { cause?: unknown; reason?: ToolsReasonCode } = {},
  ) {
    super(options.reason ?? 'signer_error', detail, { cause: options.cause })
    this.status = status
  }
}

function reasonOf(code: string): ToolsReasonCode {
  return passedThroughCodes.find((candidate) => candidate === code) ?? 'signer_error'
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
    const code = isRecord(body) && typeof body.error === 'string' ? body.error : 'error'
    const detail = isRecord(body) && typeof body.detail === 'string' ? `: ${body.detail}` : ''
    throw new SignerAnswerError(
      response.status,
      `${what} answered ${response.status} ${code}${detail}`,
      { reason: reasonOf(code) },
    )
  }
  if (!isRecord(body)) throw signerError(`the signer's answer to ${what} is not an object`)
  return body
}

function text(answer: Answer, field: string, pattern: RegExp, what: string): string {
  const value = answer[field]
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw signerError(`the signer's answer to ${what} has no valid ${field}`)
  }
  return value
}

function amount(answer: Answer, field: string, what: string): bigint {
  return BigInt(text(answer, field, amountPattern, what))
}

function seconds(answer: Answer, field: string, what: string): number {
  const value = answer[field]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw signerError(`the signer's answer to ${what} has no valid ${field}`)
  }
  return value
}

function termsFrom(terms: unknown, what: string): GrantTermsView | null {
  if (terms === null) return null
  if (!isRecord(terms)) throw signerError(`the signer's answer to ${what} has malformed terms`)
  return {
    budget: amount(terms, 'budget', what),
    fundBy: seconds(terms, 'fundBy', what),
    spendBy: seconds(terms, 'spendBy', what),
  }
}

function grantViewFrom(answer: Answer, grantId: string): GrantView {
  const what = `GET /grants/${grantId}`
  if (answer.grantId !== grantId) throw signerError(`the signer answered ${what} for another grant`)
  const state = answer.state
  if (!isOneOf(grantStates, state)) {
    throw signerError(`the signer's answer to ${what} has an unknown state`)
  }
  return {
    grantId,
    account: text(answer, 'account', entityIdPattern, what),
    state,
    accepted: amount(answer, 'accepted', what),
    spent: amount(answer, 'spent', what),
    terms: termsFrom(answer.terms, what),
  }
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
    transactionId: text(answer, 'transactionId', transactionIdPattern, what),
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

  async function signedOpen(labGrantKey: string, labAccountId: string, lab: LabSigner) {
    const now = options.now ?? Date.now
    const body = {
      labGrantKey,
      labAccountId,
      labName: lab.labName,
      requestedAt: Math.floor(now() / 1000),
      nonce: options.nonce?.() ?? randomBytes(16).toString('hex'),
    }
    const signature = Buffer.from(await lab.sign(canonicalBytes(body))).toString('hex')
    return call(
      'POST',
      '/grants',
      { [LAB_KEY_HEADER]: lab.publicKey, [LAB_SIGNATURE_HEADER]: signature },
      body,
    )
  }

  return {
    async openGrant(labGrantKey, labAccountId, lab) {
      if (!options.token && !lab) {
        throw new ToolsError(
          'config_invalid',
          `${SIGNER_TOKEN_ENV}, or the lab's account key and name, is needed to open a grant`,
        )
      }
      const what = 'POST /grants'
      const answer = options.token
        ? await call(
            'POST',
            '/grants',
            { authorization: `Bearer ${options.token}` },
            { labGrantKey, labAccountId },
          )
        : await signedOpen(labGrantKey, labAccountId, lab as LabSigner)
      return {
        grantId: text(answer, 'grantId', grantIdForm, what),
        accountId: text(answer, 'accountId', entityIdPattern, what),
        transactionId: text(answer, 'transactionId', transactionIdPattern, what),
      }
    },
    async grant(grantId) {
      return grantViewFrom(await call('GET', `/grants/${encodeURIComponent(grantId)}`), grantId)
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
