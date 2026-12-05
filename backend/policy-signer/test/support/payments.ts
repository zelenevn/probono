import { writeFileSync } from 'node:fs'
import type { PrivateKey } from '@hiero-ledger/sdk'
import { canonicalBytes, config, type Message, type TopicMessage } from '@probono/shared'
import type { UsdcTransfer } from '../../src/grant-state.ts'
import {
  type PaymentRequest,
  PaymentRequestError,
  type PaymentRequestRefusal,
} from '../../src/payment-request.ts'

export const FEE_PAYER = config.facilitator.feePayer
export const USDC = config.usdc.tokenId
export const PAYEE = '0.0.11718303'
export const ENS_BLOCK = 7_123_456
export const NODE_1 = 'node-1.providers.probono.eth'

export function labSignature(body: unknown, key: PrivateKey): string {
  return Buffer.from(key.sign(canonicalBytes(body))).toString('hex')
}

export function paymentRequest(overrides: Partial<PaymentRequest> = {}): PaymentRequest {
  return {
    requestId: 'req-0001',
    grantId: 'grant-0011223344556677',
    provider: NODE_1,
    model: 'small',
    amount: '10000',
    asset: USDC,
    payTo: PAYEE,
    feePayer: FEE_PAYER,
    requestedAt: 1_796_375_473,
    ...overrides,
  }
}

export function topicMessage(message: Message, payer: string, seconds: number): TopicMessage {
  return { sequenceNumber: seconds, consensusTimestamp: `${seconds}.000000000`, payer, message }
}

export function mirrorTxId(payer: string, seconds: number, nanos = 0): string {
  return `${payer}-${seconds}-${String(nanos).padStart(9, '0')}`
}

export function usdcTransfer(
  payer: string,
  from: string,
  to: string,
  amount: bigint,
  at: number,
): UsdcTransfer {
  return {
    transactionId: mirrorTxId(payer, at),
    consensusTimestamp: `${at}.000000001`,
    memo: '',
    movements: [
      { account: from, amount: -amount },
      { account: to, amount },
    ],
  }
}

export async function requestRefusal(run: () => unknown): Promise<PaymentRequestRefusal> {
  try {
    await run()
  } catch (error) {
    if (error instanceof PaymentRequestError) return error.code
    throw error
  }
  throw new Error('the request was answered')
}

type DirectoryEntry = { account: string; status: string }

export function writeProviderDirectory(
  path: string,
  providers: Record<string, DirectoryEntry>,
  block = ENS_BLOCK,
): string {
  writeFileSync(path, `${JSON.stringify({ block, providers }, null, 2)}\n`)
  return path
}
