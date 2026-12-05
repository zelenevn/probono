import {
  AccountCreateTransaction,
  AccountDeleteTransaction,
  AccountId,
  Client,
  Hbar,
  PrivateKey,
  TokenAssociateTransaction,
  TokenDissociateTransaction,
  TokenId,
  TopicCreateTransaction,
  type Transaction,
  TransferTransaction,
} from '@hiero-ledger/sdk'
import { config, toMirrorTxId } from '@probono/shared'
import { fetchJson } from './mirror.ts'

export type Operator = { accountId: string; key: PrivateKey }

const usdc = TokenId.fromString(config.usdc.tokenId)

function isDerHex(text: string): boolean {
  return /^30[0-9a-f]+$/i.test(text) && text.length > 64
}

export async function operatorFrom(env: Record<string, string | undefined>): Promise<Operator> {
  const accountId = env.HEDERA_OPERATOR_ID?.trim()
  const text = env.HEDERA_OPERATOR_KEY?.trim().replace(/^0x/, '')
  if (!accountId || accountId.includes('xxxxx') || !text) {
    throw new Error('HEDERA_OPERATOR_ID and HEDERA_OPERATOR_KEY must be set in the root .env')
  }
  if (isDerHex(text)) {
    try {
      return { accountId, key: PrivateKey.fromStringDer(text) }
    } catch {
      throw new Error('HEDERA_OPERATOR_KEY is not a valid DER private key')
    }
  }
  const account = await fetchJson<{ key?: { _type?: string } }>(`/api/v1/accounts/${accountId}`)
  const type = account.key?._type
  try {
    if (type === 'ED25519') return { accountId, key: PrivateKey.fromStringED25519(text) }
    if (type === 'ECDSA_SECP256K1') return { accountId, key: PrivateKey.fromStringECDSA(text) }
  } catch {
    throw new Error('HEDERA_OPERATOR_KEY is not a valid private key')
  }
  throw new Error(`the operator's key type is ${String(type)}; a raw key needs ED25519 or ECDSA`)
}

export function clientFor(operator: Operator): Client {
  return Client.forTestnet().setOperator(operator.accountId, operator.key)
}

async function submit(
  client: Client,
  transaction: Transaction,
  signers: readonly PrivateKey[] = [],
): Promise<string> {
  const frozen = transaction.freezeWith(client)
  for (const key of signers) await frozen.sign(key)
  const response = await frozen.execute(client)
  await response.getReceipt(client)
  return toMirrorTxId(response.transactionId.toString())
}

export async function createTopic(
  client: Client,
  memo: string,
): Promise<{ topicId: string; transactionId: string }> {
  const response = await new TopicCreateTransaction().setTopicMemo(memo).execute(client)
  const receipt = await response.getReceipt(client)
  if (!receipt.topicId) throw new Error('the topic receipt carries no topic ID')
  return {
    topicId: receipt.topicId.toString(),
    transactionId: toMirrorTxId(response.transactionId.toString()),
  }
}

export async function createAccount(
  client: Client,
  key: PrivateKey,
  hbar: number,
  memo: string,
): Promise<{ accountId: string; transactionId: string }> {
  const response = await new AccountCreateTransaction()
    .setKeyWithoutAlias(key.publicKey)
    .setInitialBalance(new Hbar(hbar))
    .setAccountMemo(memo)
    .execute(client)
  const receipt = await response.getReceipt(client)
  if (!receipt.accountId) throw new Error('the account receipt carries no account ID')
  return {
    accountId: receipt.accountId.toString(),
    transactionId: toMirrorTxId(response.transactionId.toString()),
  }
}

export function associateUsdc(client: Client, accountId: string, key: PrivateKey): Promise<string> {
  const transaction = new TokenAssociateTransaction()
    .setAccountId(AccountId.fromString(accountId))
    .setTokenIds([usdc])
  return submit(client, transaction, [key])
}

export function dissociateUsdc(
  client: Client,
  accountId: string,
  key: PrivateKey,
): Promise<string> {
  const transaction = new TokenDissociateTransaction()
    .setAccountId(AccountId.fromString(accountId))
    .setTokenIds([usdc])
  return submit(client, transaction, [key])
}

export function transferUsdc(
  client: Client,
  args: { from: string; to: string; units: bigint; signers?: readonly PrivateKey[] },
): Promise<string> {
  const amount = Number(args.units)
  const transaction = new TransferTransaction()
    .addTokenTransfer(usdc, AccountId.fromString(args.from), -amount)
    .addTokenTransfer(usdc, AccountId.fromString(args.to), amount)
  return submit(client, transaction, args.signers ?? [])
}

export function deleteAccount(
  client: Client,
  args: { accountId: string; key: PrivateKey; transferTo: string },
): Promise<string> {
  const transaction = new AccountDeleteTransaction()
    .setAccountId(AccountId.fromString(args.accountId))
    .setTransferAccountId(AccountId.fromString(args.transferTo))
  return submit(client, transaction, [args.key])
}
