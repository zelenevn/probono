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
import { type CallRecord, defaultRecordsDir, saveCallRecord } from './records.ts'

export const PAYMENT_SIGNATURE_HEADER = 'PAYMENT-SIGNATURE'
export const MIN_VALIDITY_LEFT_MS = 30_000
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
  recordPath: string | undefined
  warning: ToolsError | undefined
}

type Settings = Required<Pick<PaidCallOptions, 'maxAttempts' | 'retryDelayMs' | 'clock'>> &
  PaidCallOptions

type Delivery =
  | { delivered: true; completion: Completion }
  | { delivered: false; refused: boolean; error: ToolsError }

type CheckedPayment = SignedPayment & { validUntilMs: number }

type CallContext = {
  endpoint: URL
  request: InferenceRequest
  quote: Quote
  payment: CheckedPayment
  settings: Settings
}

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
    retryDelayMs: 2_000,
    clock: systemClock,
    ...options,
  }
  positiveInteger(settings.maxAttempts, 'maxAttempts')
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

function providerReason(status: number, text: string): string {
  const fields = ['error', 'errorReason', 'invalidReason', 'errorMessage', 'invalidMessage']
  try {
    const body = JSON.parse(text) as Record<string, unknown>
    const reasons = fields
      .map((field) => body?.[field])
      .filter((value) => typeof value === 'string')
    if (reasons.length > 0) return `HTTP ${status}: ${reasons.join('; ')}`
  } catch {
    return `HTTP ${status}: ${text.slice(0, 200)}`
  }
  return `HTTP ${status}`
}

async function attemptPaidRequest(
  endpoint: URL,
  body: string,
  header: string,
  settings: Settings,
): Promise<Delivery> {
  let response: Response
  try {
    response = await postToProvider(
      endpoint,
      body,
      { [PAYMENT_SIGNATURE_HEADER]: header },
      settings,
    )
  } catch (error) {
    if (!(error instanceof ToolsError)) throw error
    return { delivered: false, refused: error.reason !== 'provider_unreachable', error }
  }
  let text: string
  try {
    text = await response.text()
  } catch (error) {
    if (settings.signal?.aborted) throw error
    const detail = 'connection dropped while reading the answer'
    const dropped = new ToolsError('provider_unreachable', detail, { cause: error })
    return { delivered: false, refused: false, error: dropped }
  }
  if (response.status === 200) {
    try {
      return { delivered: true, completion: parseCompletion(text) }
    } catch (error) {
      if (!(error instanceof ToolsError)) throw error
      return { delivered: false, refused: false, error }
    }
  }
  const error = new ToolsError('provider_error', providerReason(response.status, text))
  return { delivered: false, refused: response.status < 500, error }
}

async function deliverPayment(context: CallContext, body: string): Promise<Delivery> {
  const { endpoint, quote, payment, settings } = context
  const header = paymentHeader(quote, payment)
  let outcome: Delivery | undefined
  for (let attempt = 1; attempt <= settings.maxAttempts; attempt += 1) {
    outcome = await attemptPaidRequest(endpoint, body, header, settings)
    if (outcome.delivered || outcome.refused || attempt === settings.maxAttempts) return outcome
    await settings.clock.sleep(settings.retryDelayMs * attempt)
    settings.signal?.throwIfAborted()
  }
  return (
    outcome ?? {
      delivered: false,
      refused: true,
      error: new ToolsError('provider_error', 'no attempt'),
    }
  )
}

function mirrorOptions(settings: Settings) {
  return {
    fetch: settings.fetch,
    signal: settings.signal,
    mirrorNodeUrl: settings.mirrorNodeUrl,
    timeoutMs: settings.mirrorTimeoutMs,
  }
}

function expectedCredit(quote: Quote) {
  return { payTo: quote.payTo, asset: quote.asset, amount: quote.amount }
}

async function paymentFateAfterWindow(context: CallContext): Promise<PaymentStatus> {
  const { payment, quote, settings } = context
  for (;;) {
    const status = await lookupPayment(
      payment.transactionId,
      expectedCredit(quote),
      mirrorOptions(settings),
    )
    if (status.found) return status
    const left = payment.validUntilMs - settings.clock.now()
    if (left <= 0) return status
    await settings.clock.sleep(Math.min(MIRROR_POLL_MS, left))
    settings.signal?.throwIfAborted()
  }
}

async function recordCall(
  context: CallContext,
  outcome: CallRecord['outcome'],
  answer: string | null,
): Promise<{ path: string } | { failure: ToolsError }> {
  const { endpoint, request, quote, payment, settings } = context
  try {
    const path = await saveCallRecord(settings.recordsDir ?? defaultRecordsDir(), {
      transactionId: payment.transactionId,
      outcome,
      endpoint: endpoint.toString(),
      request,
      answer,
      reqHash: reqHash(request),
      resHash: answer === null ? null : resHash(answer),
      amount: quote.amount.toString(),
      asset: quote.asset,
      payTo: quote.payTo,
      paidAt: new Date(settings.clock.now()).toISOString(),
    })
    return { path }
  } catch (error) {
    const detail = `could not save the call record: ${error instanceof Error ? error.message : String(error)}`
    return {
      failure: new ToolsError('record_failed', detail, {
        transactionId: payment.transactionId,
        cause: error,
      }),
    }
  }
}

async function answeredResult(
  context: CallContext,
  completion: Completion,
): Promise<PaidCallResult> {
  const { endpoint, request, quote, payment } = context
  const saved = await recordCall(context, 'answered', completion.answer)
  return {
    answer: completion.answer,
    transactionId: payment.transactionId,
    hashscanUrl: hashscanUrl(payment.transactionId),
    amount: quote.amount,
    asset: quote.asset,
    payTo: quote.payTo,
    endpoint: endpoint.toString(),
    reqHash: reqHash(request),
    resHash: resHash(completion.answer),
    usage: completion.usage,
    recordPath: 'path' in saved ? saved.path : undefined,
    warning: 'failure' in saved ? saved.failure : undefined,
  }
}

async function paidButNoAnswer(context: CallContext, cause: ToolsError): Promise<ToolsError> {
  const saved = await recordCall(context, 'paid_but_no_answer', null)
  const recordNote = 'failure' in saved ? `; ${saved.failure.detail}` : ''
  return new ToolsError('paid_but_no_answer', `paid, but no answer: ${cause.detail}${recordNote}`, {
    transactionId: context.payment.transactionId,
    cause,
  })
}

async function settleUndelivered(
  context: CallContext,
  failure: Extract<Delivery, { delivered: false }>,
): Promise<never> {
  const { payment, quote, settings } = context
  const { transactionId } = payment
  const fate = failure.refused
    ? await lookupPayment(transactionId, expectedCredit(quote), mirrorOptions(settings))
    : await paymentFateAfterWindow(context)
  if (fate.found && fate.result === 'SUCCESS') throw await paidButNoAnswer(context, failure.error)
  if (fate.found) {
    throw new ToolsError(
      'payment_failed',
      `payment reached consensus as ${fate.result}; provider said ${failure.error.detail}`,
      { transactionId, cause: failure.error },
    )
  }
  if (failure.refused) {
    throw new ToolsError(
      'payment_failed',
      `provider refused the payment: ${failure.error.detail}`,
      {
        transactionId,
        cause: failure.error,
      },
    )
  }
  throw new ToolsError(
    'payment_expired',
    `validity window passed and the Mirror Node does not show the payment: ${failure.error.detail}`,
    { transactionId, cause: failure.error },
  )
}

function abortedAfterSigning(error: unknown, transactionId: string): ToolsError {
  return new ToolsError('aborted', 'call aborted after the payment was signed', {
    transactionId,
    cause: error,
  })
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
  const quote = await obtainQuote(endpoint, body, settings)
  const payment = checkPayment(await payer.signPayment(quote), quote, settings.clock.now())
  const context: CallContext = { endpoint, request, quote, payment, settings }
  try {
    const delivery = await deliverPayment(context, body)
    if (delivery.delivered) return await answeredResult(context, delivery.completion)
    return await settleUndelivered(context, delivery)
  } catch (error) {
    if (error instanceof ToolsError) throw error
    if (settings.signal?.aborted) throw abortedAfterSigning(error, payment.transactionId)
    throw error
  }
}
