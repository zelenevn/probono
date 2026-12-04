import { randomBytes } from 'node:crypto'
import type { PublicKey } from '@hiero-ledger/sdk'
import { canonicalBytes, config } from '@probono/shared'
import { countersignPayment } from './countersign.ts'
import { ToolsError } from './errors.ts'
import type { GrantKey } from './grant-keys.ts'
import type { PaymentSigner, SignedPayment } from './payer.ts'
import { HEDERA_TESTNET, type Quote } from './quote.ts'
import {
  type PaymentDecision,
  type PaymentRequestBody,
  SignerAnswerError,
  type SignerClient,
} from './signer-client.ts'

export const SIGNER_ATTEMPTS = 3
export const SIGNER_RETRY_MS = 1_000

export type GrantPayerDeps = {
  signer: Pick<SignerClient, 'requestPayment'>
  grant: Pick<GrantKey, 'grantId' | 'accountId' | 'privateKey'>
  provider: string
  providerAccount: string
  model: string
  policyKey: PublicKey
  newRequestId?: () => string
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  attempts?: number
  signal?: AbortSignal
}

const defaultSleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))

export function newRequestId(): string {
  return `req-${randomBytes(12).toString('hex')}`
}

function isRetryable(error: unknown): boolean {
  if (error instanceof SignerAnswerError) return error.status >= 500
  return error instanceof ToolsError && error.reason === 'signer_unreachable'
}

function requestBody(quote: Quote, deps: GrantPayerDeps, nowMs: number): PaymentRequestBody {
  return {
    requestId: (deps.newRequestId ?? newRequestId)(),
    grantId: deps.grant.grantId,
    provider: deps.provider,
    model: deps.model,
    amount: quote.amount.toString(),
    asset: quote.asset,
    payTo: quote.payTo,
    feePayer: quote.feePayer,
    requestedAt: Math.floor(nowMs / 1_000),
  }
}

async function askSigner(
  body: PaymentRequestBody,
  signature: string,
  deps: GrantPayerDeps,
): Promise<PaymentDecision> {
  const attempts = deps.attempts ?? SIGNER_ATTEMPTS
  const sleep = deps.sleep ?? defaultSleep
  for (let attempt = 1; ; attempt += 1) {
    deps.signal?.throwIfAborted()
    try {
      return await deps.signer.requestPayment(body, signature)
    } catch (error) {
      if (attempt >= attempts || !isRetryable(error)) throw error
    }
    await sleep(SIGNER_RETRY_MS * attempt)
  }
}

async function countersign(
  decision: Extract<PaymentDecision, { approved: true }>,
  quote: Quote,
  deps: GrantPayerDeps,
  nowMs: number,
): Promise<SignedPayment> {
  const signed = await countersignPayment(
    Buffer.from(decision.transaction, 'base64'),
    {
      grantAccountId: deps.grant.accountId,
      payTo: quote.payTo,
      tokenId: quote.asset,
      amount: quote.amount,
      feePayer: quote.feePayer,
    },
    deps.policyKey,
    deps.grant.privateKey,
    nowMs,
  )
  if (signed.transactionId !== decision.transactionId) {
    throw new ToolsError(
      'payment_invalid',
      `the signer named ${decision.transactionId}, the bytes carry ${signed.transactionId}`,
    )
  }
  return signed
}

export function grantPaymentSigner(deps: GrantPayerDeps): PaymentSigner {
  const now = deps.now ?? Date.now
  return {
    async signPayment(quote) {
      if (quote.network !== HEDERA_TESTNET || quote.asset !== config.usdc.tokenId) {
        throw new ToolsError('quote_invalid', `refusing to pay ${quote.asset} on ${quote.network}`)
      }
      if (quote.payTo !== deps.providerAccount) {
        throw new ToolsError(
          'quote_invalid',
          `the quote pays ${quote.payTo}, but ${deps.provider} resolves to ${deps.providerAccount}`,
        )
      }
      deps.signal?.throwIfAborted()
      const body = requestBody(quote, deps, now())
      const signature = Buffer.from(deps.grant.privateKey.sign(canonicalBytes(body))).toString(
        'hex',
      )
      const decision = await askSigner(body, signature, deps)
      if (!decision.approved) throw new ToolsError('signer_refused', decision.reason)
      return countersign(decision, quote, deps, now())
    },
  }
}
