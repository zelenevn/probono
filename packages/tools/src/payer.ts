import {
  AccountId,
  Client,
  type PrivateKey,
  TokenId,
  Transaction,
  TransactionId,
  TransferTransaction,
} from '@hiero-ledger/sdk'
import { config, entityIdPattern, toMirrorTxId } from '@probono/shared'
import { ToolsError } from './errors.ts'
import { HEDERA_TESTNET, type Quote } from './quote.ts'

export const PAYMENT_VALID_SECONDS = 120

export type SignedPayment = {
  transactionBytes: Uint8Array
  transactionId: string
}

export interface PaymentSigner {
  signPayment(quote: Quote): Promise<SignedPayment>
}

export type TokenTransfer = { tokenId: string; accountId: string; amount: bigint }
export type HbarTransfer = { accountId: string; tinybars: bigint }

export type PaymentDescription = {
  transactionId: string
  feePayer: string
  validStartMs: number
  validSeconds: number
  hbarTransfers: HbarTransfer[]
  tokenTransfers: TokenTransfer[]
}

export function singleKeyPaymentSigner(account: {
  accountId: string
  privateKey: PrivateKey
}): PaymentSigner {
  if (!entityIdPattern.test(account.accountId)) {
    throw new ToolsError('payer_invalid', `payer ${account.accountId} is not an account id`)
  }
  const payer = AccountId.fromString(account.accountId)
  return {
    async signPayment(quote) {
      if (quote.network !== HEDERA_TESTNET || quote.asset !== config.usdc.tokenId) {
        throw new ToolsError('quote_invalid', `refusing to sign ${quote.asset} on ${quote.network}`)
      }
      const token = TokenId.fromString(quote.asset)
      const transfer = new TransferTransaction()
        .addTokenTransfer(token, payer, -quote.amount)
        .addTokenTransfer(token, AccountId.fromString(quote.payTo), quote.amount)
        .setTransactionId(TransactionId.generate(AccountId.fromString(quote.feePayer)))
        .setTransactionValidDuration(PAYMENT_VALID_SECONDS)
      const client = Client.forTestnet()
      try {
        transfer.freezeWith(client)
      } finally {
        client.close()
      }
      const signed = await transfer.sign(account.privateKey)
      return {
        transactionBytes: signed.toBytes(),
        transactionId: toMirrorTxId(signed.transactionId?.toString() ?? ''),
      }
    },
  }
}

function decodeTransfer(bytes: Uint8Array): TransferTransaction {
  let transaction: Transaction
  try {
    transaction = Transaction.fromBytes(bytes)
  } catch (error) {
    throw new ToolsError('payment_invalid', 'payment bytes are not a Hedera transaction', {
      cause: error,
    })
  }
  if (!(transaction instanceof TransferTransaction)) {
    throw new ToolsError('payment_invalid', 'payment is not a transfer transaction')
  }
  return transaction
}

export function describePayment(bytes: Uint8Array): PaymentDescription {
  const transfer = decodeTransfer(bytes)
  const id = transfer.transactionId
  const validStart = id?.validStart
  if (!id?.accountId || !validStart) {
    throw new ToolsError('payment_invalid', 'payment carries no transaction id')
  }
  const tokenTransfers: TokenTransfer[] = []
  for (const [tokenId, amounts] of transfer.tokenTransfers) {
    for (const [accountId, amount] of amounts) {
      tokenTransfers.push({
        tokenId: tokenId.toString(),
        accountId: accountId.toString(),
        amount: BigInt(amount.toString()),
      })
    }
  }
  const hbarTransfers: HbarTransfer[] = []
  for (const [accountId, hbar] of transfer.hbarTransfers) {
    hbarTransfers.push({
      accountId: accountId.toString(),
      tinybars: BigInt(hbar.toTinybars().toString()),
    })
  }
  return {
    transactionId: toMirrorTxId(id.toString()),
    feePayer: id.accountId.toString(),
    validStartMs: validStart.toDate().getTime(),
    validSeconds: transfer.transactionValidDuration,
    hbarTransfers,
    tokenTransfers,
  }
}
