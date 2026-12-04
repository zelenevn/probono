import { AccountId, Client, PrivateKey } from '@hiero-ledger/sdk'
import { config } from '../src/config.ts'
import { fetchMirror } from '../src/mirror.ts'

function requireEnv(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`Missing environment variable ${name}`)
  return value
}

export async function parseKey(
  accountId: string,
  keyText: string,
  fetchImpl: typeof fetch = fetch,
): Promise<PrivateKey> {
  const trimmed = keyText.trim().replace(/^0x/, '')
  if (trimmed.startsWith('30')) return PrivateKey.fromStringDer(trimmed)
  const response = await fetchMirror(`${config.mirrorNodeUrl}/api/v1/accounts/${accountId}`, {
    fetch: fetchImpl,
  })
  if (!response.ok) throw new Error(`Mirror Node returned ${response.status} for ${accountId}`)
  const account = (await response.json()) as { key?: { _type?: unknown } | null } | null
  const keyType = account?.key?._type
  if (keyType === 'ECDSA_SECP256K1') return PrivateKey.fromStringECDSA(trimmed)
  if (keyType === 'ED25519') return PrivateKey.fromStringED25519(trimmed)
  throw new Error(
    `Unsupported key type ${JSON.stringify(keyType)} on ${accountId}: expected ED25519 or ECDSA_SECP256K1`,
  )
}

export async function operatorClient(): Promise<{ client: Client; operatorId: string }> {
  const operatorId = AccountId.fromString(requireEnv('HEDERA_OPERATOR_ID')).toString()
  const key = await parseKey(operatorId, requireEnv('HEDERA_OPERATOR_KEY'))
  return { client: Client.forTestnet().setOperator(operatorId, key), operatorId }
}
