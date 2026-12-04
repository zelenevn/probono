import {
  AccountId,
  Client,
  ContractExecuteTransaction,
  ContractId,
  Hbar,
  PrivateKey,
  type TransactionId,
} from '@hiero-ledger/sdk'
import { mirrorGet } from './saucerswap.ts'

export const TINYBAR_PER_HBAR = 100_000_000n

export type Signer = { accountId: string; key: PrivateKey }

function requireTestnet(): void {
  const network = process.env.HEDERA_NETWORK?.trim()
  if (network && network !== 'testnet') throw new Error(`HEDERA_NETWORK is ${network}; this spike runs on testnet only`)
}

export async function loadOperator(): Promise<Signer> {
  requireTestnet()
  const accountId = process.env.HEDERA_OPERATOR_ID?.trim()
  const keyText = process.env.HEDERA_OPERATOR_KEY?.trim().replace(/^0x/, '')
  if (!accountId || !keyText) throw new Error('HEDERA_OPERATOR_ID and HEDERA_OPERATOR_KEY must be set')
  if (keyText.startsWith('30') && keyText.length > 64) return { accountId, key: parseKey(() => PrivateKey.fromStringDer(keyText)) }
  const account = await mirrorGet<{ key?: { _type?: string } }>(`/api/v1/accounts/${accountId}`)
  if (account.key?._type === 'ECDSA_SECP256K1') return { accountId, key: parseKey(() => PrivateKey.fromStringECDSA(keyText)) }
  if (account.key?._type === 'ED25519') return { accountId, key: parseKey(() => PrivateKey.fromStringED25519(keyText)) }
  throw new Error(`account ${accountId} has key type ${account.key?._type}`)
}

function parseKey(build: () => PrivateKey): PrivateKey {
  try {
    return build()
  } catch {
    throw new Error('HEDERA_OPERATOR_KEY is not a valid private key')
  }
}

export function clientFor(signer: Signer): Client {
  return Client.forTestnet().setOperator(AccountId.fromString(signer.accountId), signer.key)
}

export function contractCall(contract: string, data: string, payableTinybar: bigint, gas: number): ContractExecuteTransaction {
  return new ContractExecuteTransaction()
    .setContractId(ContractId.fromString(contract))
    .setGas(gas)
    .setPayableAmount(Hbar.fromTinybars(payableTinybar.toString()))
    .setFunctionParameters(Buffer.from(data.slice(2), 'hex'))
}

export function mirrorTxId(transactionId: TransactionId): string {
  const text = transactionId.toString()
  const [account, time] = text.split('@')
  const [seconds, nanos] = (time ?? '').split('.')
  return `${account}-${seconds}-${(nanos ?? '').padEnd(9, '0')}`
}

export type MirrorTransaction = {
  result: string
  consensus_timestamp: string
  charged_tx_fee: number
  transfers: { account: string; amount: number }[]
  token_transfers: { token_id: string; account: string; amount: number }[]
}

export async function waitForMirror(txId: string, timeoutMs = 60_000): Promise<{ tx: MirrorTransaction; seenAfterMs: number }> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    try {
      const body = await mirrorGet<{ transactions: (MirrorTransaction & { nonce: number; scheduled: boolean })[] }>(
        `/api/v1/transactions/${txId}`,
      )
      const records = body.transactions.filter((tx) => !tx.scheduled && (tx.nonce === 0 || tx.result === 'SUCCESS'))
      const parent = records.find((tx) => tx.nonce === 0)
      if (parent) {
        const tx: MirrorTransaction = {
          ...parent,
          transfers: records.flatMap((record) => record.transfers ?? []),
          token_transfers: records.flatMap((record) => record.token_transfers ?? []),
        }
        return { tx, seenAfterMs: Date.now() - started }
      }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 1_000))
  }
  throw new Error(`transaction ${txId} not on the Mirror Node after ${timeoutMs} ms`)
}

export async function recipientAddress(accountId: string): Promise<string> {
  const account = await mirrorGet<{ evm_address?: string }>(`/api/v1/accounts/${accountId}`)
  if (!account.evm_address) throw new Error(`account ${accountId} has no EVM address on the Mirror Node`)
  return account.evm_address
}

export async function gasPriceTinybar(): Promise<bigint> {
  const body = await mirrorGet<{ fees: { gas: number; transaction_type: string }[] }>('/api/v1/network/fees')
  const fee = body.fees.find((entry) => entry.transaction_type === 'ContractCall')
  if (!fee) throw new Error('no ContractCall gas price on the Mirror Node')
  return BigInt(fee.gas)
}

export async function balances(accountId: string, token: string): Promise<{ tinybar: bigint; token: bigint }> {
  type Account = { balance: { balance: number; tokens: { token_id: string; balance: number }[] } }
  const account = await mirrorGet<Account>(`/api/v1/accounts/${accountId}`)
  const held = account.balance.tokens.find((entry) => entry.token_id === token)?.balance ?? 0
  return { tinybar: BigInt(account.balance.balance), token: BigInt(held) }
}
