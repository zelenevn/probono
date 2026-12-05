import { createHash } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { join } from 'node:path'
import { defsSchema } from '@probono/shared'
import type { Feed } from './feed.ts'
import { readIfPresent, writeAtomically } from './files.ts'
import { HttpError, header, isRecord } from './http.ts'
import type { AccountReader } from './mirror.ts'
import type { NonceBook } from './nonces.ts'
import type { Route } from './server.ts'
import { agentSigned, soloKeys, walletSigned } from './signatures.ts'
import { CLOCK_SKEW_MS, checkTimes, parseSignedText, readTime } from './signed-text.ts'

export type Kind = 'spec' | 'report'

export type GrantReader = (grantId: string) => Promise<{ labAccountId: string } | null>

export type UploadDeps = {
  store: UploadStore
  nonces: NonceBook
  accounts: AccountReader
  grants: GrantReader
  feed: Feed
  allowedDomains: string[]
  publicUrl: string
  now?: () => number
}

export const MAX_UPLOAD_BYTES = 1024 * 1024
const MAX_WALLET_BODY_BYTES = Math.ceil((MAX_UPLOAD_BYTES * 4) / 3) + 16 * 1024
const TIMESTAMP_WINDOW_SECONDS = 60
const UPLOAD_TITLE = 'Probono upload'
const NETWORK = 'hedera:testnet'
const accountPattern = new RegExp(defsSchema.$defs.account.pattern)
const grantIdText = '[a-z0-9-]{4,40}'
const grantIdPattern = new RegExp(`^${grantIdText}$`)
const noncePattern = /^[A-Za-z0-9_-]{8,128}$/
const base64Text = /^[A-Za-z0-9+/]*={0,2}$/

const kinds: Record<Kind, { folder: string; extension: string; contentType: string }> = {
  spec: { folder: 'specs', extension: 'md', contentType: 'text/plain; charset=utf-8' },
  report: { folder: 'reports', extension: 'html', contentType: 'text/html; charset=utf-8' },
}

const REPORT_POLICY = "sandbox; default-src 'none'; style-src 'unsafe-inline'"

export class UploadStore {
  readonly #dir: string

  constructor(dir: string) {
    this.#dir = dir
  }

  #path(kind: Kind, grantId: string): string {
    const { folder, extension } = kinds[kind]
    return join(this.#dir, folder, `${grantId}.${extension}`)
  }

  write(kind: Kind, grantId: string, bytes: Uint8Array): Promise<void> {
    return writeAtomically(this.#path(kind, grantId), bytes)
  }

  read(kind: Kind, grantId: string): Promise<Buffer | null> {
    return readIfPresent(this.#path(kind, grantId))
  }
}

function payloadInvalid(detail: string): never {
  throw new HttpError(400, 'payload_invalid', detail)
}

function messageInvalid(detail: string): never {
  throw new HttpError(400, 'message_invalid', detail)
}

const sha256Hex = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

function checkSize(bytes: Uint8Array): void {
  if (bytes.length > MAX_UPLOAD_BYTES) {
    throw new HttpError(413, 'too_large', `an upload is at most ${MAX_UPLOAD_BYTES} bytes`)
  }
}

async function soloKeysOf(deps: UploadDeps, accountId: string) {
  const account = await deps.accounts(accountId)
  if (!account) {
    throw new HttpError(400, 'account_unknown', `the Mirror Node shows no account ${accountId}`)
  }
  return soloKeys(account.key)
}

async function checkUploader(deps: UploadDeps, grantId: string, accountId: string) {
  const grant = await deps.grants(grantId)
  if (!grant) throw new HttpError(404, 'unknown_grant', `the policy signer knows no ${grantId}`)
  if (grant.labAccountId !== accountId) {
    throw new HttpError(
      403,
      'not_grant_lab',
      `${grantId} was opened for ${grant.labAccountId}, not ${accountId}`,
    )
  }
}

async function checkPosted(
  deps: UploadDeps,
  kind: Kind,
  grantId: string,
  labAccount: string,
  sha: string,
) {
  const hashes: string[] = []
  for (const { message, payer } of await deps.feed.messages()) {
    if (payer !== labAccount || !('grantId' in message) || message.grantId !== grantId) continue
    if (kind === 'spec' && message.type === 'grant.request') hashes.push(message.specHash)
    if (kind === 'report' && message.type === 'grant.result') hashes.push(message.resultHash)
  }
  if (hashes.length > 0 && !hashes.includes(sha)) {
    const what = kind === 'spec' ? 'grant.request' : 'grant.result'
    throw new HttpError(
      409,
      'already_posted',
      `the feed holds the ${what} of ${grantId}; only the bytes of its posted hash are accepted`,
    )
  }
}

async function store(
  deps: UploadDeps,
  kind: Kind,
  grantId: string,
  bytes: Uint8Array,
  sha: string,
) {
  await deps.store.write(kind, grantId, bytes)
  const { folder, extension } = kinds[kind]
  return {
    status: 201,
    body: {
      url: `${deps.publicUrl}/${folder}/${grantId}.${extension}`,
      sha256: sha,
      bytes: bytes.length,
    },
  }
}

function requiredHeader(request: IncomingMessage, name: string): string {
  const value = header(request, name)?.trim()
  if (!value) payloadInvalid(`the ${name} header is missing`)
  return value
}

function grantIdOf(params: string[]): string {
  const grantId = params[0] ?? ''
  if (!grantIdPattern.test(grantId))
    throw new HttpError(404, 'unknown_grant', `${grantId} is not a grant ID`)
  return grantId
}

async function agentUpload(
  deps: UploadDeps,
  kind: Kind,
  grantId: string,
  request: IncomingMessage,
  bytes: Buffer,
) {
  const account = requiredHeader(request, 'x-probono-account')
  const publicKey = requiredHeader(request, 'x-probono-public-key')
  const timestampText = requiredHeader(request, 'x-probono-timestamp')
  const signature = requiredHeader(request, 'x-probono-signature')
  if (!accountPattern.test(account)) payloadInvalid('X-Probono-Account must be an account ID')
  if (!/^[0-9]{1,12}$/.test(timestampText))
    payloadInvalid('X-Probono-Timestamp must be Unix seconds')
  checkSize(bytes)
  const timestamp = Number(timestampText)
  const now = (deps.now ?? Date.now)()
  if (Math.abs(now / 1000 - timestamp) > TIMESTAMP_WINDOW_SECONDS) {
    throw new HttpError(
      400,
      'message_expired',
      `the timestamp is more than ${TIMESTAMP_WINDOW_SECONDS} s away`,
    )
  }
  const sha = sha256Hex(bytes)
  const keys = await soloKeysOf(deps, account)
  if (!agentSigned({ kind, grantId, sha256: sha, timestamp }, publicKey, signature, keys)) {
    throw new HttpError(401, 'signature_invalid', `no valid signature by a key of ${account}`)
  }
  await checkUploader(deps, grantId, account)
  await checkPosted(deps, kind, grantId, account, sha)
  return store(deps, kind, grantId, bytes, sha)
}

function readWalletBody(body: unknown) {
  if (!isRecord(body)) payloadInvalid('the body must be a JSON object')
  const { accountId, message, signatureMap, contentBase64 } = body
  if (typeof accountId !== 'string' || !accountPattern.test(accountId)) {
    payloadInvalid('accountId must be an account ID')
  }
  if (typeof message !== 'string' || typeof signatureMap !== 'string') {
    payloadInvalid('message and signatureMap must be strings')
  }
  if (typeof contentBase64 !== 'string' || !base64Text.test(contentBase64)) {
    payloadInvalid('contentBase64 must be base64')
  }
  return { accountId, message, signatureMap, bytes: Buffer.from(contentBase64, 'base64') }
}

async function walletUpload(deps: UploadDeps, kind: Kind, grantId: string, body: unknown) {
  const { accountId, message, signatureMap, bytes } = readWalletBody(body)
  checkSize(bytes)
  const sha = sha256Hex(bytes)
  const text = parseSignedText(message)
  if (!text || text.title !== UPLOAD_TITLE) messageInvalid('the message is not a Probono upload')
  if (!deps.allowedDomains.includes(text.domain)) {
    messageInvalid(`the message was signed for ${text.domain}, which is not allowed`)
  }
  const line = (key: string) => text.fields[key] ?? messageInvalid(`the message has no ${key} line`)
  if (text.account !== accountId) messageInvalid('the message names another account')
  if (line('Kind') !== kind) messageInvalid(`the message is for a ${line('Kind')}, not a ${kind}`)
  if (line('Grant') !== grantId) messageInvalid(`the message is for another grant`)
  if (line('SHA-256') !== sha) messageInvalid('the signed SHA-256 is not the hash of the content')
  if (line('Network') !== NETWORK) messageInvalid(`the signed network is not ${NETWORK}`)
  if (line('Version') !== '1') messageInvalid('the message version is not 1')
  const nonce = line('Nonce')
  if (!noncePattern.test(nonce)) messageInvalid('the nonce must be 8 to 128 letters or digits')
  const issuedAt = readTime(line('Issued At')) ?? messageInvalid('Issued At is not a time')
  const expiresAt =
    readTime(line('Expiration Time')) ?? messageInvalid('Expiration Time is not a time')
  const now = (deps.now ?? Date.now)()
  const late = checkTimes(issuedAt, expiresAt, now)
  if (late) throw new HttpError(400, 'message_expired', late)
  if (await deps.nonces.seen(nonce)) {
    throw new HttpError(409, 'nonce_reused', 'this nonce was accepted before')
  }
  if (!walletSigned(message, signatureMap, await soloKeysOf(deps, accountId))) {
    throw new HttpError(401, 'signature_invalid', `no valid signature by a key of ${accountId}`)
  }
  await checkUploader(deps, grantId, accountId)
  await checkPosted(deps, kind, grantId, accountId, sha)
  await deps.nonces.spend(nonce, expiresAt + CLOCK_SKEW_MS, now)
  return store(deps, kind, grantId, bytes, sha)
}

function kindRoutes(deps: UploadDeps, kind: Kind): Route[] {
  const { folder, extension, contentType } = kinds[kind]
  const upload = new RegExp(`^/${folder}/(${grantIdText})$`)
  const download = new RegExp(`^/${folder}/(${grantIdText})\\.${extension}$`)
  return [
    {
      method: 'PUT',
      pattern: upload,
      access: 'signed',
      maxBodyBytes: MAX_UPLOAD_BYTES,
      handle: async ({ request, params, body }) =>
        agentUpload(deps, kind, grantIdOf(params), request, await body()),
    },
    {
      method: 'POST',
      pattern: upload,
      access: 'signed',
      maxBodyBytes: MAX_WALLET_BODY_BYTES,
      handle: async ({ params, json }) => walletUpload(deps, kind, grantIdOf(params), await json()),
    },
    {
      method: 'GET',
      pattern: download,
      access: 'public',
      handle: async ({ params }) => {
        const grantId = grantIdOf(params)
        const bytes = await deps.store.read(kind, grantId)
        if (!bytes) throw new HttpError(404, 'not_found', `no ${kind} for ${grantId}`)
        return {
          status: 200,
          bytes,
          headers: {
            'content-type': contentType,
            'x-content-type-options': 'nosniff',
            'cache-control': 'no-cache',
            ...(kind === 'report' ? { 'content-security-policy': REPORT_POLICY } : {}),
          },
        }
      },
    },
  ]
}

export function uploadRoutes(deps: UploadDeps): Route[] {
  return [...kindRoutes(deps, 'spec'), ...kindRoutes(deps, 'report')]
}
