import { PublicKey } from '@hiero-ledger/sdk'
import { checkGrantKey, config, entityIdPattern, type GrantKeyMember } from '@probono/shared'
import { clockOf, type Sleep } from './clock.ts'
import { ToolsError } from './errors.ts'
import {
  integerAmount,
  isNotFoundBody,
  type MirrorOptions,
  mirrorGet,
  mirrorUrl,
} from './mirror.ts'
import { isRecord } from './patterns.ts'

export const POLICY_KEY_ENV = 'PROBONO_POLICY_KEY'
export const ACCOUNT_WAIT_ATTEMPTS = 15
export const ACCOUNT_WAIT_MS = 2_000

export type AccountReadOptions = MirrorOptions & {
  sleep?: Sleep
  attempts?: number
}

export type GrantKeyMembers = {
  policy: GrantKeyMember
  lab: GrantKeyMember
  refund: GrantKeyMember
}

const publicKeyHex = /^(?:[0-9a-f]{64}|0[23][0-9a-f]{64})$/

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

async function readOnce(accountId: string, options: MirrorOptions): Promise<unknown> {
  const { status, ok, body } = await mirrorGet(
    mirrorUrl(`/api/v1/accounts/${accountId}`, options),
    options,
  )
  if (status === 404 && isNotFoundBody(body)) return undefined
  if (!ok) throw new ToolsError('mirror_error', `Mirror Node returned HTTP ${status}`)
  if (!isRecord(body) || !('key' in body)) {
    throw new ToolsError('mirror_error', `the Mirror Node's account ${accountId} has no key`)
  }
  return body.key
}

export async function readUsdcBalance(
  accountId: string,
  options: MirrorOptions = {},
): Promise<bigint> {
  const url = mirrorUrl(`/api/v1/accounts/${accountId}/tokens`, options)
  url.searchParams.set('token.id', config.usdc.tokenId)
  const { status, ok, body } = await mirrorGet(url, options)
  if (!ok)
    throw new ToolsError(
      'mirror_error',
      `Mirror Node returned HTTP ${status} for the tokens of ${accountId}`,
    )
  const tokens = isRecord(body) ? body.tokens : undefined
  if (!Array.isArray(tokens)) {
    throw new ToolsError('mirror_error', `the Mirror Node lists no tokens for ${accountId}`)
  }
  const entry = tokens.find((token) => isRecord(token) && token.token_id === config.usdc.tokenId)
  if (!entry) return 0n
  const balance = integerAmount(entry.balance)
  if (balance === undefined || balance < 0n) {
    throw new ToolsError(
      'mirror_error',
      `the Mirror Node shows a malformed USDC balance for ${accountId}`,
    )
  }
  return balance
}

export async function readAccountKeyIfShown(
  accountId: string,
  options: MirrorOptions = {},
): Promise<unknown> {
  if (!entityIdPattern.test(accountId)) {
    throw new ToolsError('request_invalid', `${accountId} is not an account ID`)
  }
  return readOnce(accountId, options)
}

export async function readAccountKey(
  accountId: string,
  options: AccountReadOptions = {},
): Promise<unknown> {
  if (!entityIdPattern.test(accountId)) {
    throw new ToolsError('request_invalid', `${accountId} is not an account ID`)
  }
  const attempts = options.attempts ?? ACCOUNT_WAIT_ATTEMPTS
  const { sleep } = clockOf(options)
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
