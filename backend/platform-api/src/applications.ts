import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { PublicKey } from '@hiero-ledger/sdk'
import { canonicalize, defsSchema } from '@probono/shared'
import type { NameResolver, Namespace } from '@probono/tools'
import type { ApplicationRecord, ApplicationStore, Decision, Role } from './application-store.ts'
import { HttpError, isRecord } from './http.ts'
import type { AccountReader } from './mirror.ts'
import { resolveOrUpstream } from './names.ts'
import type { NonceBook } from './nonces.ts'
import type { Route } from './server.ts'
import { agentSigned, allKeys, sameKey, soloKeys, walletSigned } from './signatures.ts'
import {
  applicationTemplate,
  CLOCK_SKEW_MS,
  checkTimes,
  isNonce,
  parseSignedText,
  readTime,
} from './signed-text.ts'

export type ApplicationDeps = {
  accounts: AccountReader
  resolveName: NameResolver
  store: ApplicationStore
  nonces: NonceBook
  allowedDomains: string[]
  adminToken: string
  now?: () => number
  newId?: () => string
  onSubmitted?: (record: ApplicationRecord) => void
}

export const NETWORK = 'hedera:testnet'
const MESSAGE_VERSION = '1'
const HOUR_MS = 60 * 60 * 1000
const PER_ACCOUNT_PER_HOUR = 5
const ALL_PER_HOUR = 30
const MAX_FORM_FIELDS = 40
const MAX_FORM_VALUE = 4_000
const MAX_LABEL = 40
const MAX_APPLICATION_BYTES = 256 * 1024
const accountPattern = new RegExp(defsSchema.$defs.account.pattern)
const labelPattern = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/
const formHashPattern = /^sha256:[0-9a-f]{64}$/
const idPattern = /^app-[0-9a-f]{16}$/
const ensTransactionPattern = /^0x[0-9a-f]{64}$/
const roles: readonly Role[] = ['lab', 'donor', 'provider']
const namespaces: Record<Role, Namespace> = { lab: 'labs', donor: 'donors', provider: 'providers' }
const applicationFields = [
  'role',
  'ensName',
  'applicantAccount',
  'agentAccount',
  'network',
  'formHash',
  'nonce',
  'issuedAt',
  'expiresAt',
]

type Claim = {
  role: Role
  ensName: string
  applicantAccount: string
  agentAccount: string
  network: string
  formHash: string
  nonce: string
  issuedAt: number
  expiresAt: number
}

type Submission = {
  role: Role
  form: Record<string, string>
  claim: Claim
  verify: (keys: PublicKey[]) => boolean
  signedWith: 'wallet' | 'agent'
}

function payloadInvalid(detail: string): never {
  throw new HttpError(400, 'payload_invalid', detail)
}

function messageInvalid(detail: string): never {
  throw new HttpError(400, 'message_invalid', detail)
}

export function hashOfForm(form: Record<string, string>): string {
  return `sha256:${createHash('sha256').update(canonicalize(form), 'utf8').digest('hex')}`
}

export function requestedName(role: Role, label: string): string {
  return `${label}.${namespaces[role]}.probono.eth`
}

function readRole(value: unknown): Role {
  if (typeof value !== 'string' || !roles.includes(value as Role)) {
    payloadInvalid('role must be lab, donor or provider')
  }
  return value as Role
}

function isHttpUrl(text: string): boolean {
  try {
    const url = new URL(text)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

function readForm(role: Role, value: unknown): Record<string, string> {
  if (!isRecord(value)) payloadInvalid('form must be an object')
  const entries = Object.entries(value)
  if (entries.length > MAX_FORM_FIELDS)
    payloadInvalid(`form has more than ${MAX_FORM_FIELDS} fields`)
  for (const [key, field] of entries) {
    if (!key.isWellFormed() || (typeof field === 'string' && !field.isWellFormed())) {
      payloadInvalid('the form holds an invalid Unicode character')
    }
    if (typeof field !== 'string' || field.length > MAX_FORM_VALUE) {
      payloadInvalid(`form.${key} must be a string of at most ${MAX_FORM_VALUE} characters`)
    }
  }
  const form = value as Record<string, string>
  if (!form.label || form.label.length > MAX_LABEL || !labelPattern.test(form.label)) {
    payloadInvalid('form.label must be lowercase letters, digits and inner hyphens')
  }
  if (!form.agentAccount || !accountPattern.test(form.agentAccount)) {
    payloadInvalid('form.agentAccount must be an account ID like 0.0.1234')
  }
  if (role === 'provider') {
    if (!form.endpoint || !isHttpUrl(form.endpoint)) {
      payloadInvalid('form.endpoint must be an http or https base URL')
    }
    const models = (form.models ?? '').split(',').map((model) => model.trim())
    if (models.some((model) => model.length === 0)) {
      payloadInvalid('form.models must be a comma-separated list of model names')
    }
  }
  return form
}

function readString(body: Record<string, unknown>, field: string): string {
  const value = body[field]
  if (typeof value !== 'string' || value.length === 0) payloadInvalid(`${field} must be a string`)
  return value
}

function readNonce(value: string): string {
  if (!isNonce(value)) messageInvalid('the nonce must be 32 lowercase hex characters')
  return value
}

function claimTime(value: unknown, field: string): number {
  const time = readTime(value)
  if (time === null) messageInvalid(`${field} must be a time like 2026-12-05T18:22:00.000Z`)
  return time
}

function walletSubmission(body: Record<string, unknown>, deps: ApplicationDeps): Submission {
  const role = readRole(body.role)
  const form = readForm(role, body.form)
  const message = readString(body, 'message')
  const signatureMap = readString(body, 'signatureMap')
  const accountId = readString(body, 'accountId')
  if (!accountPattern.test(accountId)) payloadInvalid('accountId must be an account ID')
  const text = parseSignedText(message, applicationTemplate)
  if (!text) messageInvalid('the message does not follow the Probono application text')
  if (!deps.allowedDomains.includes(text.domain)) {
    messageInvalid(`the message was signed for ${text.domain}, which is not allowed`)
  }
  if (text.account !== accountId) messageInvalid('the message names another account')
  const line = (key: string) => text.fields[key] ?? ''
  if (line('Version') !== MESSAGE_VERSION) messageInvalid('the message version is not 1')
  return {
    role,
    form,
    claim: {
      role: line('Role') as Role,
      ensName: line('Requested name'),
      applicantAccount: line('Applicant account'),
      agentAccount: line('Agent account'),
      network: line('Network'),
      formHash: line('Form hash'),
      nonce: readNonce(line('Nonce')),
      issuedAt: claimTime(line('Issued At'), 'Issued At'),
      expiresAt: claimTime(line('Expiration Time'), 'Expiration Time'),
    },
    verify: (keys) => walletSigned(message, signatureMap, keys),
    signedWith: 'wallet',
  }
}

function agentSubmission(body: Record<string, unknown>): Submission {
  const role = readRole(body.role)
  const form = readForm(role, body.form)
  const publicKey = readString(body, 'publicKey')
  const signature = readString(body, 'signature')
  const application = body.application
  if (!isRecord(application)) payloadInvalid('application must be an object')
  const unknown = Object.keys(application).filter((field) => !applicationFields.includes(field))
  if (unknown.length > 0) payloadInvalid(`application has unknown fields: ${unknown.join(', ')}`)
  const text = (field: string) => {
    const value = application[field]
    if (typeof value !== 'string') payloadInvalid(`application.${field} must be a string`)
    return value
  }
  return {
    role,
    form,
    claim: {
      role: text('role') as Role,
      ensName: text('ensName'),
      applicantAccount: text('applicantAccount'),
      agentAccount: text('agentAccount'),
      network: text('network'),
      formHash: text('formHash'),
      nonce: readNonce(text('nonce')),
      issuedAt: claimTime(application.issuedAt, 'issuedAt'),
      expiresAt: claimTime(application.expiresAt, 'expiresAt'),
    },
    verify: (keys) => agentSigned(application, publicKey, signature, keys),
    signedWith: 'agent',
  }
}

function readSubmission(body: unknown, deps: ApplicationDeps): Submission {
  if (!isRecord(body)) payloadInvalid('the body must be a JSON object')
  if (body.application !== undefined) return agentSubmission(body)
  if (body.message !== undefined) return walletSubmission(body, deps)
  return payloadInvalid('the body needs message and signatureMap, or application and signature')
}

function checkClaim({ role, form, claim }: Submission, applicant: string | null): void {
  if (claim.role !== role) messageInvalid('the signed role is not the submitted role')
  if (claim.ensName !== requestedName(role, form.label ?? '')) {
    messageInvalid(`the signed name is not ${requestedName(role, form.label ?? '')}`)
  }
  if (applicant !== null && claim.applicantAccount !== applicant) {
    messageInvalid('the signed applicant account is not the submitting account')
  }
  if (!accountPattern.test(claim.applicantAccount))
    messageInvalid('the applicant account is malformed')
  if (claim.agentAccount !== form.agentAccount) {
    messageInvalid('the signed agent account is not the form’s')
  }
  if (claim.network !== NETWORK) messageInvalid(`the signed network is not ${NETWORK}`)
  if (!formHashPattern.test(claim.formHash) || claim.formHash !== hashOfForm(form)) {
    messageInvalid('the signed form hash is not the hash of the submitted form')
  }
}

async function accountKey(deps: ApplicationDeps, accountId: string): Promise<unknown> {
  const account = await deps.accounts(accountId)
  if (!account) {
    throw new HttpError(400, 'account_unknown', `the Mirror Node shows no account ${accountId}`)
  }
  return account.key
}

function ownerKeyOn(applicantKey: unknown, agentKey: unknown, same: boolean): boolean {
  if (same) return true
  const agentKeys = allKeys(agentKey)
  return allKeys(applicantKey).some((key) => agentKeys.some((other) => sameKey(key, other)))
}

function admit(record: ApplicationRecord, now: number) {
  return (existing: ApplicationRecord[]) => {
    const open = existing.find(
      (other) => other.ensName === record.ensName && other.status !== 'rejected',
    )
    if (open) {
      throw new HttpError(
        409,
        'name_taken',
        `application ${open.id} already asks for ${record.ensName}`,
      )
    }
    const recent = existing.filter((other) => now - Date.parse(other.submittedAt) < HOUR_MS)
    const fromAccount = recent.filter((other) => other.ownerAccount === record.ownerAccount)
    if (fromAccount.length >= PER_ACCOUNT_PER_HOUR || recent.length >= ALL_PER_HOUR) {
      throw new HttpError(
        429,
        'too_many_applications',
        `at most ${PER_ACCOUNT_PER_HOUR} applications from one account and ${ALL_PER_HOUR} in all in an hour`,
      )
    }
  }
}

async function submit(body: unknown, deps: ApplicationDeps): Promise<ApplicationRecord> {
  const now = (deps.now ?? Date.now)()
  const submission = readSubmission(body, deps)
  const { claim, form, role } = submission
  const applicant = isRecord(body) && typeof body.accountId === 'string' ? body.accountId : null
  checkClaim(submission, applicant)
  const late = checkTimes(claim.issuedAt, claim.expiresAt, now)
  if (late) throw new HttpError(400, 'message_expired', late)
  if (await deps.nonces.seen(claim.nonce)) {
    throw new HttpError(409, 'nonce_reused', 'this nonce was accepted before')
  }
  const applicantKey = await accountKey(deps, claim.applicantAccount)
  const agentKey = await accountKey(deps, claim.agentAccount)
  if (!submission.verify(soloKeys(applicantKey))) {
    throw new HttpError(
      401,
      'signature_invalid',
      `no valid signature by a key of ${claim.applicantAccount}`,
    )
  }
  if (await resolveOrUpstream(deps.resolveName, claim.ensName, namespaces[role])) {
    throw new HttpError(409, 'name_taken', `${claim.ensName} already resolves in ENS`)
  }
  const record: ApplicationRecord = {
    id: (deps.newId ?? (() => `app-${randomBytes(8).toString('hex')}`))(),
    role,
    status: 'submitted',
    ensName: claim.ensName,
    label: form.label ?? '',
    agentAccount: claim.agentAccount,
    ownerAccount: claim.applicantAccount,
    ownerKeyOnAgentAccount: ownerKeyOn(
      applicantKey,
      agentKey,
      claim.applicantAccount === claim.agentAccount,
    ),
    form,
    submittedAt: new Date(now).toISOString(),
    approvedAt: null,
    nameIssuedAt: null,
    rejectedAt: null,
    rejectionReason: null,
    ensTransaction: null,
    signedWith: submission.signedWith,
  }
  const saved = await deps.store.add(record, async (existing) => {
    admit(record, now)(existing)
    await deps.nonces.refuseSeen(claim.nonce)
  })
  await deps.nonces.record(claim.nonce, claim.expiresAt + CLOCK_SKEW_MS, now)
  return saved
}

/** What anyone may read: the contact email is for reviewers, so only the admin routes return it. */
export function publicView(record: ApplicationRecord) {
  const { signedWith: _signedWith, form, ...view } = record
  const { email: _email, ...publicForm } = form
  return { ...view, form: publicForm }
}

function digest(text: string): Buffer {
  return createHash('sha256').update(text, 'utf8').digest()
}

export function authorizeAdmin(request: IncomingMessage, token: string): void {
  const presented = /^Bearer (.+)$/i.exec(request.headers.authorization ?? '')?.[1] ?? ''
  if (!timingSafeEqual(digest(presented), digest(token)) || presented.length === 0) {
    throw new HttpError(401, 'unauthorized', 'this route needs the admin bearer token')
  }
}

function readDecision(body: unknown): Decision {
  if (!isRecord(body)) payloadInvalid('the body must be a JSON object')
  if (body.decision === 'approve') return { decision: 'approve' }
  if (body.decision === 'reject') {
    if (typeof body.reason !== 'string' || body.reason.trim().length === 0) {
      payloadInvalid('reject needs a reason')
    }
    return { decision: 'reject', reason: body.reason.trim() }
  }
  if (body.decision === 'ens_transaction') {
    if (
      typeof body.ensTransaction !== 'string' ||
      !ensTransactionPattern.test(body.ensTransaction)
    ) {
      payloadInvalid('ens_transaction needs ensTransaction, a transaction hash like 0x…')
    }
    return { decision: 'ens_transaction', ensTransaction: body.ensTransaction }
  }
  if (body.decision === 'name_issued') {
    const transaction = body.ensTransaction ?? null
    if (
      transaction !== null &&
      (typeof transaction !== 'string' || !ensTransactionPattern.test(transaction))
    ) {
      payloadInvalid('ensTransaction must be a transaction hash like 0x…, or null when unknown')
    }
    return { decision: 'name_issued', ensTransaction: transaction }
  }
  return payloadInvalid('decision must be approve, reject, ens_transaction or name_issued')
}

function newestFirst(records: ApplicationRecord[]): ApplicationRecord[] {
  return records
    .map((record, index) => ({ record, index }))
    .sort(
      (a, b) =>
        Date.parse(b.record.submittedAt) - Date.parse(a.record.submittedAt) || b.index - a.index,
    )
    .map(({ record }) => record)
}

export function applicationRoutes(deps: ApplicationDeps): Route[] {
  return [
    {
      method: 'POST',
      pattern: /^\/applications$/,
      access: 'signed',
      maxBodyBytes: MAX_APPLICATION_BYTES,
      handle: async ({ json }) => {
        const record = await submit(await json(), deps)
        try {
          deps.onSubmitted?.(record)
        } catch {
          // a failing hook must not turn a saved application into an error
        }
        return { status: 201, body: { id: record.id, status: record.status } }
      },
    },
    {
      method: 'GET',
      pattern: /^\/applications$/,
      access: 'public',
      handle: async ({ url }) => {
        const account = url.searchParams.get('account') ?? ''
        if (!accountPattern.test(account))
          payloadInvalid('account must be an account ID like 0.0.1234')
        const mine = (await deps.store.all()).filter((record) => record.ownerAccount === account)
        return {
          status: 200,
          body: {
            applications: newestFirst(mine).map(({ id, role, status, ensName, submittedAt }) => ({
              id,
              role,
              status,
              ensName,
              submittedAt,
            })),
          },
        }
      },
    },
    {
      method: 'GET',
      pattern: /^\/applications\/([^/]+)$/,
      access: 'public',
      handle: async ({ params }) => {
        const id = params[0] ?? ''
        const record = idPattern.test(id) ? await deps.store.get(id) : null
        if (!record) throw new HttpError(404, 'unknown_application', `no application ${id}`)
        return { status: 200, body: publicView(record) }
      },
    },
    {
      method: 'GET',
      pattern: /^\/admin\/applications$/,
      access: 'admin',
      handle: async ({ request }) => {
        authorizeAdmin(request, deps.adminToken)
        return { status: 200, body: { applications: newestFirst(await deps.store.all()) } }
      },
    },
    {
      method: 'POST',
      pattern: /^\/admin\/applications\/([^/]+)\/decision$/,
      access: 'admin',
      handle: async ({ request, params, json }) => {
        authorizeAdmin(request, deps.adminToken)
        const decision = readDecision(await json())
        const id = params[0] ?? ''
        if (!idPattern.test(id))
          throw new HttpError(404, 'unknown_application', `no application ${id}`)
        const record = await deps.store.decide(id, decision, (deps.now ?? Date.now)())
        return { status: 200, body: publicView(record) }
      },
    },
  ]
}
