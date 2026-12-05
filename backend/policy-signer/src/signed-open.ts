import { proto } from '@hiero-ledger/proto'
import type { PublicKey } from '@hiero-ledger/sdk'
import { canonicalBytes, entityIdPattern } from '@probono/shared'
import { type AgentStatus, EnsNameError, parseAgentName } from '@probono/shared/ens'
import {
  type OpenedGrant,
  OpenGrantError,
  type OpenGrantRefusal,
  parsePublicKeyHex,
} from './open-grant.ts'
import { isRecord } from './records.ts'

export type LabRecord = { account: string | null; status: AgentStatus }

export type ResolveLab = (name: string) => Promise<LabRecord>

export class LabResolverError extends Error {
  override name = 'LabResolverError'
}

export type LabSignatureHeaders = { key: string | undefined; signature: string | undefined }

export type OpenBody = { labGrantKey: string; labAccountId: string }

export type SignedOpenDeps = {
  resolveLab: ResolveLab | null
  accountKey: (accountId: string) => Promise<unknown>
  now: () => number
  nonces: NonceStore
  open: (body: OpenBody) => Promise<OpenedGrant>
}

export const LAB_NAMESPACE = 'labs'
export const MAX_REQUEST_SKEW_SECONDS = 60
export const NONCE_WINDOW_SECONDS = 300

const signedFields = ['labGrantKey', 'labAccountId', 'labName', 'requestedAt', 'nonce']
const noncePattern = /^[A-Za-z0-9_-]{16,128}$/
const signatureHex = /^[0-9a-fA-F]{128}$/

export type NonceStore = {
  firstUse: (nonce: string, now: number) => boolean | Promise<boolean>
}

export class NonceMemory implements NonceStore {
  readonly #windowSeconds: number
  readonly #seen = new Map<string, number>()

  constructor(windowSeconds: number) {
    this.#windowSeconds = windowSeconds
  }

  firstUse(nonce: string, now: number): boolean {
    for (const [seen, at] of this.#seen) {
      if (now - at >= this.#windowSeconds) this.#seen.delete(seen)
    }
    if (this.#seen.has(nonce)) return false
    this.#seen.set(nonce, now)
    return true
  }
}

function refuse(reason: OpenGrantRefusal, detail: string): never {
  throw new OpenGrantError(reason, detail)
}

type SignedRequest = OpenBody & { labName: string; requestedAt: number; nonce: string }

function parseSignedRequest(body: unknown): SignedRequest {
  if (!isRecord(body)) refuse('invalid_request', 'the body must be a JSON object')
  const unknown = Object.keys(body).filter((field) => !signedFields.includes(field))
  if (unknown.length > 0) refuse('invalid_request', `unknown fields: ${unknown.join(', ')}`)
  const { labGrantKey, labAccountId, labName, requestedAt, nonce } = body
  if (typeof labGrantKey !== 'string') refuse('invalid_request', 'labGrantKey must be a string')
  if (typeof labAccountId !== 'string' || !entityIdPattern.test(labAccountId)) {
    refuse('invalid_request', 'labAccountId must be an account ID like 0.0.1234')
  }
  if (typeof labName !== 'string') refuse('invalid_request', 'labName must be a string')
  if (typeof requestedAt !== 'number' || !Number.isSafeInteger(requestedAt) || requestedAt < 0) {
    refuse('invalid_request', 'requestedAt must be a whole number of Unix seconds')
  }
  if (typeof nonce !== 'string' || !noncePattern.test(nonce)) {
    refuse('invalid_request', 'nonce must be 16 to 128 letters, digits, _ or -')
  }
  return { labGrantKey, labAccountId, labName, requestedAt, nonce }
}

function labNameOf(text: string): string {
  try {
    const parsed = parseAgentName(text)
    if (parsed.namespace === LAB_NAMESPACE && parsed.label !== null) return parsed.name
  } catch (error) {
    if (!(error instanceof EnsNameError)) throw error
  }
  return refuse('lab_name_invalid', `${text} is not a name under labs.probono.eth`)
}

function signingKey(headers: LabSignatureHeaders): PublicKey {
  if (headers.key === undefined || headers.signature === undefined) {
    refuse('unauthorized', 'a signed request needs X-Probono-Lab-Key and X-Probono-Lab-Signature')
  }
  try {
    return parsePublicKeyHex(headers.key, 'X-Probono-Lab-Key')
  } catch (error) {
    if (!(error instanceof OpenGrantError)) throw error
    return refuse('unauthorized', error.message.replace(/^invalid_request: /, ''))
  }
}

function signatureValid(request: SignedRequest, key: PublicKey, signature: string): boolean {
  if (!signatureHex.test(signature)) return false
  try {
    return key.verify(canonicalBytes(request), Buffer.from(signature, 'hex'))
  } catch {
    return false
  }
}

function decodeMirrorKey(mirrorKey: unknown): proto.IKey | null {
  if (!isRecord(mirrorKey) || typeof mirrorKey.key !== 'string') return null
  const hex = mirrorKey.key.toLowerCase()
  if (mirrorKey._type === 'ED25519') return { ed25519: Buffer.from(hex, 'hex') }
  if (mirrorKey._type === 'ECDSA_SECP256K1') return { ECDSASecp256k1: Buffer.from(hex, 'hex') }
  if (mirrorKey._type !== 'ProtobufEncoded' || !/^(?:[0-9a-f]{2})+$/.test(hex)) return null
  try {
    return proto.Key.decode(Buffer.from(hex, 'hex'))
  } catch {
    return null
  }
}

function sameBytes(bytes: Uint8Array | null | undefined, hex: string): boolean {
  return bytes !== null && bytes !== undefined && Buffer.from(bytes).toString('hex') === hex
}

function signsAlone(key: proto.IKey, ed25519Hex: string | null, ecdsaHex: string | null): boolean {
  if (ed25519Hex !== null && sameBytes(key.ed25519, ed25519Hex)) return true
  if (ecdsaHex !== null && sameBytes(key.ECDSASecp256k1, ecdsaHex)) return true
  const threshold = key.thresholdKey
  if (threshold) {
    const members = threshold.keys?.keys ?? []
    return (
      threshold.threshold === 1 &&
      members.some((member) => signsAlone(member, ed25519Hex, ecdsaHex))
    )
  }
  const list = key.keyList?.keys ?? []
  const [only] = list
  return list.length === 1 && only !== undefined && signsAlone(only, ed25519Hex, ecdsaHex)
}

export function keySignsAlone(mirrorKey: unknown, key: PublicKey): boolean {
  const decoded = decodeMirrorKey(mirrorKey)
  if (!decoded) return false
  const raw = key.toStringRaw().toLowerCase()
  return key.type === 'secp256k1' ? signsAlone(decoded, null, raw) : signsAlone(decoded, raw, null)
}

async function checkLabName(resolveLab: ResolveLab, request: SignedRequest): Promise<void> {
  const name = labNameOf(request.labName)
  const record = await resolveLab(name)
  if (record.account !== request.labAccountId) {
    refuse(
      'lab_name_mismatch',
      `${name} resolves to ${record.account ?? 'no account'}, not ${request.labAccountId}`,
    )
  }
  if (record.status === 'delisted') refuse('lab_delisted', `${name} is delisted`)
}

async function verify(
  body: unknown,
  headers: LabSignatureHeaders,
  deps: SignedOpenDeps,
): Promise<SignedRequest> {
  const { resolveLab } = deps
  if (!resolveLab) {
    refuse(
      'names_not_from_ens',
      'this signer does not read names from ENS, so it opens grants only with its token',
    )
  }
  const request = parseSignedRequest(body)
  labNameOf(request.labName)
  const key = signingKey(headers)
  const now = deps.now()
  if (Math.abs(request.requestedAt - now) > MAX_REQUEST_SKEW_SECONDS) {
    refuse('stale_request', `requestedAt is more than ${MAX_REQUEST_SKEW_SECONDS} s from now`)
  }
  await checkLabName(resolveLab, request)
  if (!keySignsAlone(await deps.accountKey(request.labAccountId), key)) {
    refuse(
      'lab_key_not_on_account',
      `the key is not one of the keys of ${request.labAccountId} that may sign alone`,
    )
  }
  if (!signatureValid(request, key, headers.signature ?? '')) {
    refuse('signature_invalid', 'the signature does not verify over the canonical body')
  }
  if (!(await deps.nonces.firstUse(request.nonce, now))) {
    refuse('nonce_reused', `the nonce was used in the last ${NONCE_WINDOW_SECONDS} s`)
  }
  return request
}

export function signedGrantOpener(
  deps: SignedOpenDeps,
): (body: unknown, headers: LabSignatureHeaders) => Promise<OpenedGrant> {
  return async (body, headers) => {
    const request = await verify(body, headers, deps)
    return deps.open({ labGrantKey: request.labGrantKey, labAccountId: request.labAccountId })
  }
}
