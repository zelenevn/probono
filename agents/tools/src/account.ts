import { PrivateKey } from '@hiero-ledger/sdk'
import { config, entityIdPattern, MIRROR_NODE_TIMEOUT_MS } from '@probono/shared'
import { ToolsError } from './errors.ts'
import { fetchWithTimeout, type HttpOptions } from './http.ts'

export const PAYER_ID_ENV = 'AGENT_ACCOUNT_ID'
export const PAYER_KEY_ENV = 'AGENT_ACCOUNT_KEY'

export type PayerAccount = { accountId: string; privateKey: PrivateKey }

type Env = Record<string, string | undefined>

function required(env: Env, name: string): string {
  const value = env[name]?.trim()
  if (!value || value.includes('xxxxx')) {
    throw new ToolsError('payer_invalid', `environment variable ${name} is not set`)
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

function parseKey(build: () => PrivateKey): PrivateKey {
  try {
    return build()
  } catch {
    throw new ToolsError('payer_invalid', `${PAYER_KEY_ENV} is not a valid private key`)
  }
}

export async function loadPayerAccount(env: Env, options: HttpOptions = {}): Promise<PayerAccount> {
  const accountId = required(env, PAYER_ID_ENV)
  if (!entityIdPattern.test(accountId)) {
    throw new ToolsError('payer_invalid', `${PAYER_ID_ENV} ${accountId} is not an account id`)
  }
  const keyText = required(env, PAYER_KEY_ENV).replace(/^0x/, '')
  if (keyText.startsWith('30') && keyText.length > 64) {
    return { accountId, privateKey: parseKey(() => PrivateKey.fromStringDer(keyText)) }
  }
  const keyType = await accountKeyType(accountId, options)
  if (keyType === 'ECDSA_SECP256K1') {
    return { accountId, privateKey: parseKey(() => PrivateKey.fromStringECDSA(keyText)) }
  }
  if (keyType === 'ED25519') {
    return { accountId, privateKey: parseKey(() => PrivateKey.fromStringED25519(keyText)) }
  }
  throw new ToolsError(
    'payer_invalid',
    `account ${accountId} has key type ${JSON.stringify(keyType)}: expected ED25519 or ECDSA_SECP256K1`,
  )
}
