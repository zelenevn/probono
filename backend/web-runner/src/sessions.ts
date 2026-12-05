import { randomBytes } from 'node:crypto'
import { entityIdPattern } from '@probono/shared'
import { exactFields, HttpError, payloadInvalid } from './errors.ts'
import type { AccountKeyReader } from './mirror-account.ts'
import { checkSignInMessage } from './sign-in-message.ts'
import { soloSigningKeys, verifyWalletSignature } from './wallet-signature.ts'

export const SESSION_SECONDS = 2 * 60 * 60
const MAX_MESSAGE_LENGTH = 2_000
const MAX_SIGNATURE_MAP_LENGTH = 4_000

export type Session = { token: string; accountId: string; expiresAt: string }

export type NonceBook = {
  isUsed(nonce: string, at: number): Promise<boolean>
  use(nonce: string, expiresAt: number, at: number): Promise<boolean>
}

export type SessionDeps = {
  allowedDomains: readonly string[]
  readAccountKey: AccountKeyReader
  nonces: NonceBook
  now?: () => number
  newToken?: () => string
}

export type Sessions = {
  signIn(body: unknown): Promise<Session>
  accountOf(token: string | undefined): string | null
}

type SignInBody = { accountId: string; message: string; signatureMap: string }

function newToken(): string {
  return randomBytes(32).toString('base64url')
}

function parseBody(body: unknown): SignInBody {
  const { accountId, message, signatureMap } = exactFields(body, [
    'accountId',
    'message',
    'signatureMap',
  ])
  if (typeof accountId !== 'string' || !entityIdPattern.test(accountId)) {
    throw payloadInvalid('accountId must be an account ID like 0.0.1234')
  }
  if (typeof message !== 'string' || message.length === 0 || message.length > MAX_MESSAGE_LENGTH) {
    throw payloadInvalid(
      `message must be the signed text, at most ${MAX_MESSAGE_LENGTH} characters`,
    )
  }
  if (
    typeof signatureMap !== 'string' ||
    signatureMap.length === 0 ||
    signatureMap.length > MAX_SIGNATURE_MAP_LENGTH
  ) {
    throw payloadInvalid('signatureMap must be the base64 signature map the wallet returned')
  }
  return { accountId, message, signatureMap }
}

export function createSessions(deps: SessionDeps): Sessions {
  const now = deps.now ?? Date.now
  const sessions = new Map<string, { accountId: string; expiresAt: number }>()

  function forgetOld(at: number): void {
    for (const [token, session] of sessions) if (session.expiresAt <= at) sessions.delete(token)
  }

  function nonceReused(): HttpError {
    return new HttpError(409, 'nonce_reused', 'this nonce was used before; sign a new text')
  }

  return {
    async signIn(body) {
      const { accountId, message, signatureMap } = parseBody(body)
      const at = now()
      forgetOld(at)
      const checked = checkSignInMessage(message, accountId, {
        allowedDomains: deps.allowedDomains,
        now: at,
      })
      if (await deps.nonces.isUsed(checked.nonce, at)) throw nonceReused()
      const mirrorKey = await deps.readAccountKey(accountId)
      if (mirrorKey === null) {
        throw new HttpError(400, 'account_unknown', `the Mirror Node shows no account ${accountId}`)
      }
      if (!verifyWalletSignature(message, signatureMap, soloSigningKeys(mirrorKey))) {
        throw new HttpError(
          401,
          'signature_invalid',
          `no key of ${accountId} that may sign alone signed this text`,
        )
      }
      if (!(await deps.nonces.use(checked.nonce, checked.expiresAt, at))) throw nonceReused()
      const token = (deps.newToken ?? newToken)()
      const expiresAt = at + SESSION_SECONDS * 1000
      sessions.set(token, { accountId, expiresAt })
      return { token, accountId, expiresAt: new Date(expiresAt).toISOString() }
    },
    accountOf(token) {
      if (!token) return null
      const session = sessions.get(token)
      if (!session) return null
      if (session.expiresAt <= now()) {
        sessions.delete(token)
        return null
      }
      return session.accountId
    },
  }
}
