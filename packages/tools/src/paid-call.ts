import { type InferenceRequest, reqHash, resHash } from '@probono/shared'
import { encodePaymentSignatureHeader } from '@x402/core/http'
import type { PaymentPayload } from '@x402/core/types'
import { type Completion, parseCompletion } from './completion.ts'
import { ToolsError } from './errors.ts'
import type { HttpOptions } from './http.ts'
import { lookupPayment, type PaymentStatus } from './mirror.ts'
import { describePayment, type PaymentSigner, type SignedPayment } from './payer.ts'
import { resolveProvider } from './provider.ts'
import { postToProvider, type Quote, quoteFromResponse, requestBody } from './quote.ts'
import { defaultRecordsDir, saveCallRecord } from './records.ts'

export const PAYMENT_SIGNATURE_HEADER = 'PAYMENT-SIGNATURE'
export const MIN_VALIDITY_LEFT_MS = 30_000
export const MIRROR_GRACE_MS = 20_000
export const MIRROR_POLL_MS = 3_000

export type Clock = { now(): number; sleep(ms: number): Promise<void> }

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
}

export type PaidCallOptions = HttpOptions & {
  maxAmount: bigint
  recordsDir?: string
  maxAttempts?: number
  maxPayments?: number
  retryDelayMs?: number
  mirrorNodeUrl?: string
  mirrorTimeoutMs?: number
  clock?: Clock
}

export type PaidCallResult = {
  answer: string
  transactionId: string
  hashscanUrl: string
  amount: bigint
  asset: string
  payTo: string
  endpoint: string
  reqHash: string
  resHash: string
  usage: Completion['usage']
  recordPath: string
}

type Settings = Required<
  Pick<PaidCallOptions, 'maxAttempts' | 'maxPayments' | 'retryDelayMs' | 'clock'>
> &
  PaidCallOptions

type Attempt =
  | { ok: true; completion: Completion }
  | { ok: false; retry: boolean; error: ToolsError }

type CheckedPayment = SignedPayment & { validUntilMs: number }

export function hashscanUrl(transactionId: string): string {
  return `https://hashscan.io/testnet/transaction/${transactionId}`
}

function positiveInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new ToolsError('request_invalid', `${name} must be a positive integer, got ${value}`)
  }
}

function settingsFrom(options: PaidCallOptions): Settings {
  if (typeof options?.maxAmount !== 'bigint' || options.maxAmount < 0n) {
    throw new ToolsError('request_invalid', 'maxAmount is required: a non-negative bigint')
  }
  const settings: Settings = {
    maxAttempts: 4,
    maxPayments: 2,
    retryDelayMs: 2_000,
    clock: systemClock,
    ...options,
  }
  positiveInteger(settings.maxAttempts, 'maxAttempts')
  positiveInteger(settings.maxPayments, 'maxPayments')
  return settings
}

async function obtainQuote(endpoint: URL, body: string, settings: Settings): Promise<Quote> {
  const response = await postToProvider(endpoint, body, {}, settings)
  await response.body?.cancel()
  const quote = quoteFromResponse(endpoint, response)
  if (quote.amount > settings.maxAmount) {
    throw new ToolsError(
      'over_max_amount',
      `provider asks ${quote.amount}, the limit is ${settings.maxAmount} (smallest units of ${quote.asset})`,
    )
  }
  return quote
}

function checkPayment(payment: SignedPayment, quote: Quote, nowMs: number): CheckedPayment {
  const refuse = (detail: string) =>
    new ToolsError('payment_invalid', detail, { transactionId: payment.transactionId })
  const described = describePayment(payment.transactionBytes)
  if (described.transactionId !== payment.transactionId) {
    throw refuse(`bytes carry transaction ${described.transactionId}`)
  }
  if (described.feePayer !== quote.feePayer) {
    throw refuse(`fee payer ${described.feePayer} is not ${quote.feePayer}`)
  }
  if (described.hbarTransfers.length > 0) throw refuse('payment moves HBAR')
  const credits = described.tokenTransfers.filter((transfer) => transfer.amount > 0n)
  const debits = described.tokenTransfers.filter((transfer) => transfer.amount < 0n)
  const [credit] = credits
  const [debit] = debits
  const exact =
    credits.length === 1 &&
    debits.length === 1 &&
    described.tokenTransfers.length === 2 &&
    credit?.tokenId === quote.asset &&
    debit?.tokenId === quote.asset &&
    credit.accountId === quote.payTo &&
    credit.amount === quote.amount &&
    debit.amount === -quote.amount
  if (!exact) throw refuse(`payment is not ${quote.amount} of ${quote.asset} to ${quote.payTo}`)
  const validUntilMs = described.validStartMs + described.validSeconds * 1_000
  if (validUntilMs - nowMs < MIN_VALIDITY_LEFT_MS) {
    throw refuse(`only ${Math.round((validUntilMs - nowMs) / 1000)} s of validity left`)
  }
  return { ...payment, validUntilMs }
}

function paymentHeader(quote: Quote, payment: SignedPayment): string {
  const payload: PaymentPayload = {
    x402Version: 2,
    resource: quote.paymentRequired.resource,
    accepted: quote.requirements,
    payload: { transaction: Buffer.from(payment.transactionBytes).toString('base64') },
    ...(quote.paymentRequired.extensions ? { extensions: quote.paymentRequired.extensions } : {}),
  }
  return encodePaymentSignatureHeader(payload)
}

async function attemptPaidRequest(
  endpoint: URL,
  body: string,
  header: string,
  settings: Settings,
): Promise<Attempt> {
  let response: Response
  try {
    response = await postToProvider(
      endpoint,
      body,
      { [PAYMENT_SIGNATURE_HEADER]: header },
      settings,
    )
  } catch (error) {
    if (error instanceof ToolsError) return { ok: false, retry: true, error }
    throw error
  }
  let text: string
  try {
    text = await response.text()
  } catch (error) {
    const detail = 'connection dropped while reading the answer'
    return {
      ok: false,
      retry: true,
      error: new ToolsError('provider_unreachable', detail, { cause: error }),
    }
  }
  if (response.status === 200) {
    try {
      return { ok: true, completion: parseCompletion(text) }
    } catch (error) {
      if (error instanceof ToolsError) return { ok: false, retry: true, error }
      throw error
    }
  }
  const error = new ToolsError('provider_error', `paid request answered HTTP ${response.status}`)
  return { ok: false, retry: response.status >= 500, error }
}

async function paymentFate(
  payment: CheckedPayment,
  quote: Quote,
  settings: Settings,
): Promise<PaymentStatus> {
  const { clock } = settings
  const deadline = payment.validUntilMs + MIRROR_GRACE_MS
  const expected = { payTo: quote.payTo, asset: quote.asset, amount: quote.amount }
  const mirrorOptions = {
    fetch: settings.fetch,
    signal: settings.signal,
    mirrorNodeUrl: settings.mirrorNodeUrl,
    timeoutMs: settings.mirrorTimeoutMs,
  }
  for (;;) {
    const status = await lookupPayment(payment.transactionId, expected, mirrorOptions)
    if (status.found) return status
    const left = deadline - clock.now()
    if (left <= 0) return status
    await clock.sleep(Math.min(MIRROR_POLL_MS, left))
  }
}

async function deliverPayment(
  endpoint: URL,
  body: string,
  quote: Quote,
  payment: CheckedPayment,
  settings: Settings,
): Promise<Completion | ToolsError> {
  const header = paymentHeader(quote, payment)
  let lastError: ToolsError | undefined
  for (let attempt = 1; attempt <= settings.maxAttempts; attempt += 1) {
    const outcome = await attemptPaidRequest(endpoint, body, header, settings)
    if (outcome.ok) return outcome.completion
    lastError = outcome.error
    if (!outcome.retry || attempt === settings.maxAttempts) break
    await settings.clock.sleep(settings.retryDelayMs * attempt)
  }
  return lastError ?? new ToolsError('provider_error', 'no attempt was made')
}

export async function paidCall(
  endpointTarget: string | URL,
  request: InferenceRequest,
  payer: PaymentSigner,
  options: PaidCallOptions,
): Promise<PaidCallResult> {
  const settings = settingsFrom(options)
  const endpoint = resolveProvider(endpointTarget)
  const body = requestBody(request)
  for (let paymentNumber = 1; ; paymentNumber += 1) {
    const quote = await obtainQuote(endpoint, body, settings)
    const payment = checkPayment(await payer.signPayment(quote), quote, settings.clock.now())
    const outcome = await deliverPayment(endpoint, body, quote, payment, settings)
    if (!(outcome instanceof ToolsError)) {
      return finish(endpoint, request, quote, payment, outcome, settings)
    }
    const { transactionId } = payment
    const fate = await paymentFate(payment, quote, settings)
    if (fate.found && fate.result === 'SUCCESS') {
      throw new ToolsError('paid_but_no_answer', `paid, but no answer: ${outcome.message}`, {
        transactionId,
        cause: outcome,
      })
    }
    if (fate.found) {
      throw new ToolsError('payment_failed', `payment reached consensus as ${fate.result}`, {
        transactionId,
        cause: outcome,
      })
    }
    if (paymentNumber >= settings.maxPayments) {
      throw new ToolsError('payment_expired', `payment expired unsettled: ${outcome.message}`, {
        transactionId,
        cause: outcome,
      })
    }
  }
}

async function finish(
  endpoint: URL,
  request: InferenceRequest,
  quote: Quote,
  payment: CheckedPayment,
  completion: Completion,
  settings: Settings,
): Promise<PaidCallResult> {
  const hashes = { reqHash: reqHash(request), resHash: resHash(completion.answer) }
  const recordPath = await saveCallRecord(settings.recordsDir ?? defaultRecordsDir(), {
    transactionId: payment.transactionId,
    endpoint: endpoint.toString(),
    request,
    answer: completion.answer,
    ...hashes,
    amount: quote.amount.toString(),
    asset: quote.asset,
    payTo: quote.payTo,
    paidAt: new Date(settings.clock.now()).toISOString(),
  })
  return {
    answer: completion.answer,
    transactionId: payment.transactionId,
    hashscanUrl: hashscanUrl(payment.transactionId),
    amount: quote.amount,
    asset: quote.asset,
    payTo: quote.payTo,
    endpoint: endpoint.toString(),
    ...hashes,
    usage: completion.usage,
    recordPath,
  }
}
