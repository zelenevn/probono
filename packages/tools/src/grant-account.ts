import { PublicKey } from '@hiero-ledger/sdk'
import { checkGrantKey, config, entityIdPattern, type GrantKeyMember } from '@probono/shared'
import { ToolsError } from './errors.ts'
import { fetchWithTimeout, RequestFailedError } from './http.ts'
import { isNotFoundBody, type MirrorOptions } from './mirror.ts'

export const POLICY_KEY_ENV = 'PROBONO_POLICY_KEY'
export const ACCOUNT_WAIT_ATTEMPTS = 15
export const ACCOUNT_WAIT_MS = 2_000

export type AccountReadOptions = MirrorOptions & {
  sleep?: (ms: number) => Promise<void>
  attempts?: number
}

export type GrantKeyMembers = {
  policy: GrantKeyMember
  lab: GrantKeyMember
  refund: GrantKeyMember
}

const publicKeyHex = /^(?:[0-9a-f]{64}|0[23][0-9a-f]{64})$/

const defaultSleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))

export function parsePolicyKeyHex(text: string | undefined): string {
  const hex = text?.trim().replace(/^0x/i, '').toLowerCase() ?? ''
  if (!publicKeyHex.test(hex)) {
    throw new ToolsError(
      'config_invalid',
      `${POLICY_KEY_ENV} must be the policy public key as raw hex (64 or 66 characters)`,
    )
  }
  return hex
}

export function parsePolicyPublicKey(text: string | undefined): PublicKey {
  const hex = parsePolicyKeyHex(text)
  try {
    return hex.length === 64 ? PublicKey.fromStringED25519(hex) : PublicKey.fromStringECDSA(hex)
  } catch {
    throw new ToolsError('config_invalid', `${POLICY_KEY_ENV} is not a valid public key`)
  }
}

async function fetchAccount(accountId: string, options: MirrorOptions): Promise<Response> {
  const base = options.mirrorNodeUrl ?? config.mirrorNodeUrl
  try {
    return await fetchWithTimeout(
      new URL(`/api/v1/accounts/${accountId}`, base),
      { headers: { accept: 'application/json' } },
      options,
      10_000,
    )
  } catch (error) {
    if (error instanceof RequestFailedError) {
      throw new ToolsError('mirror_error', error.message, { cause: error })
    }
    throw error
  }
}

async function readOnce(accountId: string, options: MirrorOptions): Promise<unknown> {
  const response = await fetchAccount(accountId, options)
  let body: unknown
  try {
    body = await response.json()
  } catch {
    throw new ToolsError('mirror_error', `the Mirror Node's account ${accountId} is not JSON`)
  }
  if (response.status === 404 && isNotFoundBody(body)) return undefined
  if (!response.ok) {
    throw new ToolsError('mirror_error', `Mirror Node returned HTTP ${response.status}`)
  }
  if (typeof body !== 'object' || body === null || !('key' in body)) {
    throw new ToolsError('mirror_error', `the Mirror Node's account ${accountId} has no key`)
  }
  return body.key
}

async function readJson(url: URL, options: MirrorOptions, what: string): Promise<unknown> {
  let response: Response
  try {
    response = await fetchWithTimeout(
      url,
      { headers: { accept: 'application/json' } },
      options,
      10_000,
    )
  } catch (error) {
    if (error instanceof RequestFailedError) {
      throw new ToolsError('mirror_error', error.message, { cause: error })
    }
    throw error
  }
  if (!response.ok)
    throw new ToolsError('mirror_error', `Mirror Node returned HTTP ${response.status} for ${what}`)
  try {
    return await response.json()
  } catch {
    throw new ToolsError('mirror_error', `the Mirror Node's answer for ${what} is not JSON`)
  }
}

export async function readUsdcBalance(
  accountId: string,
  options: MirrorOptions = {},
): Promise<bigint> {
  const url = new URL(
    `/api/v1/accounts/${accountId}/tokens`,
    options.mirrorNodeUrl ?? config.mirrorNodeUrl,
  )
  url.searchParams.set('token.id', config.usdc.tokenId)
  const body = await readJson(url, options, `the USDC balance of ${accountId}`)
  const tokens = (body as { tokens?: unknown } | null)?.tokens
  if (!Array.isArray(tokens)) {
    throw new ToolsError('mirror_error', `the Mirror Node lists no tokens for ${accountId}`)
  }
  const entry = tokens.find((token) => token?.token_id === config.usdc.tokenId) as
    | { balance?: unknown }
    | undefined
  if (!entry) return 0n
  const { balance } = entry
  if (
    (typeof balance === 'number' && Number.isSafeInteger(balance) && balance >= 0) ||
    (typeof balance === 'string' && /^(0|[1-9][0-9]*)$/.test(balance))
  ) {
    return BigInt(balance)
  }
  throw new ToolsError(
    'mirror_error',
    `the Mirror Node shows a malformed USDC balance for ${accountId}`,
  )
}

export async function readAccountKey(
  accountId: string,
  options: AccountReadOptions = {},
): Promise<unknown> {
  if (!entityIdPattern.test(accountId)) {
    throw new ToolsError('request_invalid', `${accountId} is not an account ID`)
  }
  const attempts = options.attempts ?? ACCOUNT_WAIT_ATTEMPTS
  const sleep = options.sleep ?? defaultSleep
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const key = await readOnce(accountId, options)
    if (key !== undefined) return key
    if (attempt < attempts) await sleep(ACCOUNT_WAIT_MS)
  }
  throw new ToolsError('mirror_error', `the Mirror Node does not show account ${accountId}`)
}

export function assertGrantAccountKey(
  mirrorKey: unknown,
  policyKeyHex: string,
  labKeyHex?: string,
): GrantKeyMembers {
  const check = checkGrantKey(mirrorKey, policyKeyHex)
  if (!check.ok) {
    throw new ToolsError('grant_key_invalid', `${check.reason}: ${check.detail}`)
  }
  if (labKeyHex !== undefined && check.keys.lab.hex !== labKeyHex.toLowerCase()) {
    throw new ToolsError(
      'grant_key_invalid',
      `the account's lab key ${check.keys.lab.hex} is not this grant's lab key ${labKeyHex}`,
    )
  }
  return check.keys
}
