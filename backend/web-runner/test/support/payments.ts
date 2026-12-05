import {
  AccountId,
  Client,
  type PrivateKey,
  TokenId,
  TransactionId,
  TransferTransaction,
} from '@hiero-ledger/sdk'
import type { InferenceRequest } from '@probono/shared'
import { config, reqHash, resHash, type TopicRead, toMirrorTxId } from '@probono/shared'
import type { PaymentDecision, SignerClient } from '@probono/tools'

type PaymentRequestBody = Parameters<SignerClient['requestPayment']>[0]

export const PROVIDER_NAME = 'gw.providers.probono.eth'
export const PROVIDER_ACCOUNT = '0.0.800'
export const ENDPOINT = 'http://gateway.test/v1'
export const PRICE = 10_000n

export async function policySignedPayment(
  body: PaymentRequestBody,
  grantAccountId: string,
  policyKey: PrivateKey,
): Promise<Extract<PaymentDecision, { approved: true }>> {
  const token = TokenId.fromString(body.asset)
  const transactionId = TransactionId.generate(AccountId.fromString(body.feePayer))
  const client = Client.forTestnet()
  let transfer: TransferTransaction
  try {
    transfer = new TransferTransaction()
      .addTokenTransfer(token, AccountId.fromString(grantAccountId), -BigInt(body.amount))
      .addTokenTransfer(token, AccountId.fromString(body.payTo), BigInt(body.amount))
      .setTransactionId(transactionId)
      .setTransactionValidDuration(120)
      .freezeWith(client)
  } finally {
    client.close()
  }
  await transfer.sign(policyKey)
  return {
    approved: true,
    transactionId: toMirrorTxId(transactionId.toString()),
    transaction: Buffer.from(transfer.toBytes()).toString('base64'),
    lapsesAt: Math.floor(Date.now() / 1000) + 120,
  }
}

function paymentRequiredHeader(): string {
  const requirements = {
    scheme: 'exact',
    network: 'hedera:testnet',
    asset: config.usdc.tokenId,
    amount: PRICE.toString(),
    payTo: PROVIDER_ACCOUNT,
    maxTimeoutSeconds: 60,
    extra: { feePayer: config.facilitator.feePayer },
  }
  const required = {
    x402Version: 2,
    resource: { url: ENDPOINT, description: 'inference', mimeType: 'application/json' },
    accepts: [requirements],
  }
  return Buffer.from(JSON.stringify(required)).toString('base64')
}

export type FakeGateway = { fetch: typeof fetch; paid: number; quoted: number; answer: string }

export function fakeGateway(answer = 'Two is the only even prime.'): FakeGateway {
  const gateway: FakeGateway = {
    paid: 0,
    quoted: 0,
    answer,
    fetch: async (_input, init) => {
      const headers = new Headers(init?.headers)
      if (!headers.get('PAYMENT-SIGNATURE')) {
        gateway.quoted += 1
        return new Response('{}', {
          status: 402,
          headers: {
            'content-type': 'application/json',
            'PAYMENT-REQUIRED': paymentRequiredHeader(),
          },
        })
      }
      gateway.paid += 1
      return Response.json({
        id: 'chatcmpl-test',
        object: 'chat.completion',
        model: 'm-1',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: gateway.answer },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
      })
    },
  }
  return gateway
}

export function receiptLog(
  receipts: { txId: string; request: InferenceRequest; answer: string; amount: string }[],
): TopicRead {
  return {
    messages: receipts.map((receipt, at) => ({
      sequenceNumber: at + 1,
      consensusTimestamp: `1796388464.00000000${at}`,
      payer: PROVIDER_ACCOUNT,
      message: {
        v: 1,
        type: 'usage.receipt',
        txId: receipt.txId,
        provider: PROVIDER_NAME,
        model: receipt.request.model,
        reqHash: reqHash(receipt.request),
        resHash: resHash(receipt.answer),
        amount: receipt.amount,
      } as never,
    })),
    rejected: [],
    nextSequence: receipts.length + 1,
  }
}
