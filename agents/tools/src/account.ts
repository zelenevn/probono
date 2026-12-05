import { PrivateKey } from '@hiero-ledger/sdk'
import { config, entityIdPattern, MIRROR_NODE_TIMEOUT_MS } from '@probono/shared'
import { ToolsError, type ToolsReasonCode } from './errors.ts'
import { fetchWithTimeout, type HttpOptions } from './http.ts'

export const PAYER_ID_ENV = 'AGENT_ACCOUNT_ID'
export const PAYER_KEY_ENV = 'AGENT_ACCOUNT_KEY'

export type PayerAccount = { accountId: string; privateKey: PrivateKey }

type Env = Record<string, string | undefined>

export type AccountSettings = { idName: string; keyName: string; reason: ToolsReasonCode }

const payerSettings: AccountSettings = {
  idName: PAYER_ID_ENV,
  keyName: PAYER_KEY_ENV,
  reason: 'payer_invalid',
}

function required(env: Env, name: string, reason: ToolsReasonCode): string {
  const value = env[name]?.trim()
  if (!value || value.includes('xxxxx')) {
    throw new ToolsError(reason, `environment variable ${name} is not set`)
  }
  return value
}

async function accountKeyType(accountId: string, options: HttpOptions): Promise<unknown> {
  const url = `${config.mirrorNodeUrl}/api/v1/accounts/${accountId}`
  const response = await fetchWithTimeout(
    url,
    { headers: { accept: 'application/json' } },
    options,
    MIRROR_NODE_TIMEOUT_MS,
  )
  if (!response.ok) {
    throw new ToolsError(
      'mirror_error',
      `Mirror Node returned HTTP ${response.status} for ${accountId}`,
    )
  }
  const account = (await response.json()) as { key?: { _type?: unknown } | null } | null
  return account?.key?._type
}

function parseKey(build: () => PrivateKey, settings: AccountSettings): PrivateKey {
  try {
    return build()
  } catch {
    throw new ToolsError(settings.reason, `${settings.keyName} is not a valid private key`)
  }
}

export async function loadAccountFrom(
  env: Env,
  settings: AccountSettings,
  options: HttpOptions = {},
): Promise<PayerAccount> {
  const { idName, keyName, reason } = settings
  const accountId = required(env, idName, reason)
  if (!entityIdPattern.test(accountId)) {
    throw new ToolsError(reason, `${idName} ${accountId} is not an account id`)
  }
  const keyText = required(env, keyName, reason).replace(/^0x/, '')
  if (keyText.startsWith('30') && keyText.length > 64) {
    return { accountId, privateKey: parseKey(() => PrivateKey.fromStringDer(keyText), settings) }
  }
  const keyType = await accountKeyType(accountId, options)
  if (keyType === 'ECDSA_SECP256K1') {
    return { accountId, privateKey: parseKey(() => PrivateKey.fromStringECDSA(keyText), settings) }
  }
  if (keyType === 'ED25519') {
    return {
      accountId,
      privateKey: parseKey(() => PrivateKey.fromStringED25519(keyText), settings),
    }
  }
  throw new ToolsError(
    reason,
    `account ${accountId} has key type ${JSON.stringify(keyType)}: expected ED25519 or ECDSA_SECP256K1`,
  )
}

export function loadPayerAccount(env: Env, options: HttpOptions = {}): Promise<PayerAccount> {
  return loadAccountFrom(env, payerSettings, options)
}
