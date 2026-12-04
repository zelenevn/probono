import { AccountId, Client, PrivateKey } from '@hiero-ledger/sdk'
import { config } from '../src/config.ts'

function requireEnv(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`Missing environment variable ${name}`)
  return value
}

async function parseKey(accountId: string, keyText: string): Promise<PrivateKey> {
  const trimmed = keyText.trim().replace(/^0x/, '')
  if (trimmed.startsWith('30')) return PrivateKey.fromStringDer(trimmed)
  const response = await fetch(`${config.mirrorNodeUrl}/api/v1/accounts/${accountId}`)
  if (!response.ok) throw new Error(`Mirror Node returned ${response.status} for ${accountId}`)
  const account = (await response.json()) as { key?: { _type?: string } }
  return account.key?._type === 'ECDSA_SECP256K1'
    ? PrivateKey.fromStringECDSA(trimmed)
    : PrivateKey.fromStringED25519(trimmed)
}

export async function operatorClient(): Promise<{ client: Client; operatorId: string }> {
  const operatorId = AccountId.fromString(requireEnv('HEDERA_OPERATOR_ID')).toString()
  const key = await parseKey(operatorId, requireEnv('HEDERA_OPERATOR_KEY'))
  return { client: Client.forTestnet().setOperator(operatorId, key), operatorId }
}
