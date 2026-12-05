import { randomBytes } from 'node:crypto'
import type { PrivateKey } from '@hiero-ledger/sdk'
import { canonicalBytes, canonicalize, entityIdPattern, sha256Hex } from '@probono/shared'
import { labelPattern, namespaceName } from '@probono/shared/ens'
import { ToolsError } from './errors.ts'
import { fetchWithTimeout, type HttpOptions, RequestFailedError } from './http.ts'
import { isRecord } from './patterns.ts'

export const PLATFORM_URL_ENV = 'PROBONO_PLATFORM_API_URL'
export const PLATFORM_TIMEOUT_MS = 20_000
export const APPLICATION_TTL_SECONDS = 600
export const APPLICATION_NETWORK = 'hedera:testnet'
export const MAX_UPLOAD_BYTES = 1024 * 1024

export type UploadKind = 'spec' | 'report'

export type Uploaded = { url: string; sha256: string; bytes: number }

export const applicationRoles = ['lab', 'donor', 'provider'] as const

export type ApplicationRole = (typeof applicationRoles)[number]

export type ApplicationInput = {
  role: ApplicationRole
  label: string
  agentAccount?: string
  fields: Record<string, string>
}

export type AgentApplication = {
  role: ApplicationRole
  ensName: string
  applicantAccount: string
  agentAccount: string
  network: string
  formHash: string
  nonce: string
  issuedAt: string
  expiresAt: string
}

export type AgentApplicationBody = {
  role: ApplicationRole
  form: Record<string, string>
  application: AgentApplication
  publicKey: string
  signature: string
}

export type SubmittedApplication = { id: string; status: string }

export type ApplicationSummary = {
  id: string
  role: string
  status: string
  ensName: string
  submittedAt: string
}

export type Applicant = { accountId: string; privateKey: PrivateKey }

export type ApplicationClock = { now?: () => number; nonce?: () => string }

export type PlatformClientOptions = HttpOptions & { url: string; now?: () => number }

export type PlatformClient = {
  submitApplication(body: AgentApplicationBody): Promise<SubmittedApplication>
  listApplications(account: string): Promise<ApplicationSummary[]>
  upload(
    kind: UploadKind,
    grantId: string,
    bytes: Uint8Array,
    uploader: Applicant,
  ): Promise<Uploaded>
}

type Answer = Record<string, unknown>

const namespaces: Record<ApplicationRole, string> = {
  lab: 'labs',
  donor: 'donors',
  provider: 'providers',
}
const reservedFields = new Set(['label', 'agentAccount'])
const fieldName = /^[A-Za-z][A-Za-z0-9]{0,39}$/
const MAX_FIELDS = 12
const MAX_FIELD_CHARS = 2_000
const applicationId = /^app-[0-9a-f]{16}$/
const nonceForm = /^[0-9a-f]{32}$/

function invalid(detail: string): never {
  throw new ToolsError('request_invalid', detail)
}

function httpUrl(text: string): boolean {
  try {
    const url = new URL(text)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

function cleanFields(fields: Record<string, string>): Record<string, string> {
  const entries = Object.entries(fields)
  if (entries.length > MAX_FIELDS) invalid(`a form has at most ${MAX_FIELDS} fields`)
  const form: Record<string, string> = {}
  for (const [name, value] of entries) {
    if (reservedFields.has(name)) invalid(`${name} is given on its own, not as a field`)
    if (!fieldName.test(name)) invalid(`field name ${JSON.stringify(name)} is not a plain word`)
    const text = value.trim()
    if (!text) invalid(`field ${name} is empty`)
    if (text.length > MAX_FIELD_CHARS)
      invalid(`field ${name} is over ${MAX_FIELD_CHARS} characters`)
    form[name] = text
  }
  return form
}

export function applicationForm(
  input: ApplicationInput,
  applicant: string,
): Record<string, string> {
  if (!labelPattern.test(input.label)) {
    invalid(
      `label ${JSON.stringify(input.label)} must be lowercase letters, digits and inner hyphens`,
    )
  }
  const agentAccount = input.agentAccount ?? applicant
  if (!entityIdPattern.test(agentAccount))
    invalid(`agent account ${agentAccount} is not an account ID`)
  const form: Record<string, string> = {
    ...cleanFields(input.fields),
    label: input.label,
    agentAccount,
  }
  if (input.role === 'provider') {
    if (!form.endpoint || !httpUrl(form.endpoint)) {
      invalid('a provider needs endpoint, an http or https base URL for the OpenAI form')
    }
    if (!form.models) invalid('a provider needs models, a comma-separated list')
  }
  return form
}

export function applicationName(role: ApplicationRole, label: string): string {
  return `${label}.${namespaceName(namespaces[role])}`
}

export function buildAgentApplication(
  input: ApplicationInput,
  applicant: Applicant,
  clock: ApplicationClock = {},
): AgentApplicationBody {
  const form = applicationForm(input, applicant.accountId)
  const issuedAt = (clock.now ?? Date.now)()
  const nonce = clock.nonce?.() ?? randomBytes(16).toString('hex')
  if (!nonceForm.test(nonce)) invalid('the nonce must be 32 lowercase hex characters')
  const application: AgentApplication = {
    role: input.role,
    ensName: applicationName(input.role, input.label),
    applicantAccount: applicant.accountId,
    agentAccount: form.agentAccount as string,
    network: APPLICATION_NETWORK,
    formHash: `sha256:${sha256Hex(canonicalize(form))}`,
    nonce,
    issuedAt: new Date(issuedAt).toISOString(),
    expiresAt: new Date(issuedAt + APPLICATION_TTL_SECONDS * 1000).toISOString(),
  }
  const signature = applicant.privateKey.sign(canonicalBytes(application))
  return {
    role: input.role,
    form,
    application,
    publicKey: applicant.privateKey.publicKey.toStringDer(),
    signature: Buffer.from(signature).toString('hex'),
  }
}

export function platformBaseUrl(url: string): URL {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new ToolsError('config_invalid', `${PLATFORM_URL_ENV} is not a URL`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ToolsError('config_invalid', `${PLATFORM_URL_ENV} must be http or https`)
  }
  if (parsed.username || parsed.password) {
    throw new ToolsError('config_invalid', `${PLATFORM_URL_ENV} must not carry credentials`)
  }
  if (!parsed.pathname.endsWith('/')) parsed.pathname = `${parsed.pathname}/`
  return parsed
}

function platformError(detail: string): ToolsError {
  return new ToolsError('platform_error', detail)
}

async function readAnswer(response: Response, what: string): Promise<Answer> {
  let body: unknown
  try {
    body = await response.json()
  } catch (error) {
    throw new ToolsError(
      'platform_error',
      `the platform's answer to ${what} is not JSON (HTTP ${response.status})`,
      { cause: error },
    )
  }
  if (!response.ok) {
    const code = isRecord(body) && typeof body.error === 'string' ? body.error : 'error'
    const detail = isRecord(body) && typeof body.detail === 'string' ? `: ${body.detail}` : ''
    throw platformError(`${what} answered ${response.status} ${code}${detail}`)
  }
  if (!isRecord(body)) throw platformError(`the platform's answer to ${what} is not an object`)
  return body
}

function text(answer: Answer, field: string, what: string, pattern = /^[\s\S]+$/): string {
  const value = answer[field]
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw platformError(`the platform's answer to ${what} has no valid ${field}`)
  }
  return value
}

function summaryFrom(entry: unknown, what: string): ApplicationSummary {
  if (!isRecord(entry)) throw platformError(`the platform's answer to ${what} lists a non-object`)
  return {
    id: text(entry, 'id', what, applicationId),
    role: text(entry, 'role', what),
    status: text(entry, 'status', what),
    ensName: text(entry, 'ensName', what),
    submittedAt: text(entry, 'submittedAt', what),
  }
}

export type PlatformCall = (
  method: 'GET' | 'POST' | 'PUT',
  path: string,
  init?: { headers?: Record<string, string>; body?: BodyInit },
) => Promise<Answer>

export function platformCaller(options: PlatformClientOptions): PlatformCall {
  const base = platformBaseUrl(options.url)
  return async (method, path, init = {}) => {
    const what = `${method} /${path.split('?')[0]}`
    let response: Response
    try {
      response = await fetchWithTimeout(
        new URL(path, base),
        {
          method,
          headers: { accept: 'application/json', ...init.headers },
          ...(init.body === undefined ? {} : { body: init.body }),
        },
        options,
        PLATFORM_TIMEOUT_MS,
      )
    } catch (error) {
      if (error instanceof RequestFailedError) {
        throw new ToolsError('platform_unreachable', `${what}: ${error.message}`, { cause: error })
      }
      throw error
    }
    return readAnswer(response, what)
  }
}

const uploadPaths: Record<UploadKind, string> = { spec: 'specs', report: 'reports' }
const grantIdForm = /^[a-z0-9-]{4,40}$/

export function uploadHeaders(
  kind: UploadKind,
  grantId: string,
  sha256: string,
  uploader: Applicant,
  timestamp: number,
): Record<string, string> {
  const signed = { kind, grantId, sha256, timestamp }
  const signature = uploader.privateKey.sign(canonicalBytes(signed))
  return {
    'x-probono-account': uploader.accountId,
    'x-probono-public-key': uploader.privateKey.publicKey.toStringDer(),
    'x-probono-timestamp': String(timestamp),
    'x-probono-signature': Buffer.from(signature).toString('hex'),
  }
}

function uploadedFrom(answer: Answer, what: string, sha256: string, size: number): Uploaded {
  const url = text(answer, 'url', what)
  if (!httpUrl(url))
    throw platformError(`the platform's answer to ${what} has no http or https url`)
  if (answer.sha256 !== sha256) {
    throw platformError(
      `the platform's answer to ${what} names sha256 ${String(answer.sha256)}, not ${sha256} of the bytes sent`,
    )
  }
  if (answer.bytes !== size) {
    throw platformError(
      `the platform's answer to ${what} names ${String(answer.bytes)} bytes, not ${size}`,
    )
  }
  return { url, sha256, bytes: size }
}

export function platformClient(options: PlatformClientOptions): PlatformClient {
  const call = platformCaller(options)
  const now = options.now ?? Date.now
  return {
    async upload(kind, grantId, bytes, uploader) {
      if (!grantIdForm.test(grantId)) invalid(`${grantId} is not a grant ID`)
      if (bytes.length > MAX_UPLOAD_BYTES) {
        invalid(
          `the ${kind} is ${bytes.length} bytes; the platform takes at most ${MAX_UPLOAD_BYTES}`,
        )
      }
      const sha256 = sha256Hex(bytes)
      const path = `${uploadPaths[kind]}/${grantId}`
      const headers = uploadHeaders(kind, grantId, sha256, uploader, Math.floor(now() / 1000))
      const answer = await call('PUT', path, {
        headers: { 'content-type': 'application/octet-stream', ...headers },
        body: new Uint8Array(bytes),
      })
      return uploadedFrom(answer, `PUT /${path}`, sha256, bytes.length)
    },
    async submitApplication(body) {
      const what = 'POST /applications'
      const answer = await call('POST', 'applications', {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      return { id: text(answer, 'id', what, applicationId), status: text(answer, 'status', what) }
    },
    async listApplications(account) {
      const what = 'GET /applications'
      const answer = await call('GET', `applications?account=${encodeURIComponent(account)}`)
      if (!Array.isArray(answer.applications)) {
        throw platformError(`the platform's answer to ${what} has no applications list`)
      }
      return answer.applications.map((entry) => summaryFrom(entry, what))
    },
  }
}
