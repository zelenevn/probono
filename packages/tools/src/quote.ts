import {
  canonicalRequest,
  config,
  entityIdPattern,
  type InferenceRequest,
  InvalidRequestError,
} from '@probono/shared'
import { decodePaymentRequiredHeader } from '@x402/core/http'
import type { PaymentRequired, PaymentRequirements } from '@x402/core/types'
import { ToolsError } from './errors.ts'
import {
  fetchWithTimeout,
  type HttpOptions,
  PROVIDER_TIMEOUT_MS,
  RedirectRefusedError,
  RequestFailedError,
} from './http.ts'
import { resolveProvider } from './provider.ts'

export const HEDERA_TESTNET = 'hedera:testnet'
export const PAYMENT_REQUIRED_HEADER = 'PAYMENT-REQUIRED'

export type Quote = {
  endpoint: string
  network: typeof HEDERA_TESTNET
  asset: string
  amount: bigint
  payTo: string
  feePayer: string
  maxTimeoutSeconds: number
  paymentRequired: PaymentRequired
  requirements: PaymentRequirements
}

const positiveInteger = /^[1-9][0-9]*$/

export function requestBody(request: InferenceRequest): string {
  try {
    return canonicalRequest(request)
  } catch (error) {
    if (error instanceof InvalidRequestError) {
      throw new ToolsError('request_invalid', error.message, { cause: error })
    }
    throw error
  }
}

export async function postToProvider(
  endpoint: URL,
  body: string,
  headers: Record<string, string>,
  options: HttpOptions,
): Promise<Response> {
  let response: Response
  try {
    response = await fetchWithTimeout(
      endpoint,
      { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body },
      options,
      PROVIDER_TIMEOUT_MS,
    )
  } catch (error) {
    if (error instanceof RedirectRefusedError) {
      throw new ToolsError('provider_error', error.message, { cause: error })
    }
    if (error instanceof RequestFailedError) {
      throw new ToolsError('provider_unreachable', error.message, { cause: error })
    }
    throw error
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel()
    throw new ToolsError('provider_error', `provider redirected with HTTP ${response.status}`)
  }
  return response
}

function decodeRequired(response: Response): PaymentRequired {
  const header = response.headers.get(PAYMENT_REQUIRED_HEADER)
  if (!header)
    throw new ToolsError('quote_invalid', `402 without a ${PAYMENT_REQUIRED_HEADER} header`)
  let decoded: unknown
  try {
    decoded = decodePaymentRequiredHeader(header)
  } catch (error) {
    throw new ToolsError('quote_invalid', `${PAYMENT_REQUIRED_HEADER} is not Base64 JSON`, {
      cause: error,
    })
  }
  if (typeof decoded !== 'object' || decoded === null) {
    throw new ToolsError('quote_invalid', `${PAYMENT_REQUIRED_HEADER} is not an object`)
  }
  const required = decoded as PaymentRequired
  if (required.x402Version !== 2) {
    throw new ToolsError(
      'quote_invalid',
      `x402 version ${String(required.x402Version)}, expected 2`,
    )
  }
  if (!Array.isArray(required.accepts)) {
    throw new ToolsError('quote_invalid', 'payment requirements carry no accepts list')
  }
  return required
}

function selectRequirements(accepts: unknown[]): PaymentRequirements {
  const entries = accepts.filter(
    (entry): entry is PaymentRequirements => typeof entry === 'object' && entry !== null,
  )
  const exact = entries.filter((entry) => entry.scheme === 'exact')
  if (exact.length === 0) throw new ToolsError('quote_invalid', 'no entry uses the exact scheme')
  const onTestnet = exact.filter((entry) => entry.network === HEDERA_TESTNET)
  if (onTestnet.length === 0) {
    const networks = exact.map((entry) => String(entry.network)).join(', ')
    throw new ToolsError('network_not_allowed', `offered on ${networks}, only ${HEDERA_TESTNET}`)
  }
  const inUsdc = onTestnet.find((entry) => entry.asset === config.usdc.tokenId)
  if (!inUsdc) {
    const assets = onTestnet.map((entry) => String(entry.asset)).join(', ')
    throw new ToolsError('asset_not_allowed', `offered in ${assets}, only ${config.usdc.tokenId}`)
  }
  return inUsdc
}

function checkRequirements(requirements: PaymentRequirements): {
  amount: bigint
  feePayer: string
} {
  const { amount, payTo, maxTimeoutSeconds, extra } = requirements
  if (typeof amount !== 'string' || !positiveInteger.test(amount)) {
    throw new ToolsError('quote_invalid', `amount ${String(amount)} is not a positive integer`)
  }
  if (typeof payTo !== 'string' || !entityIdPattern.test(payTo)) {
    throw new ToolsError('quote_invalid', `payTo ${String(payTo)} is not an account id`)
  }
  if (!Number.isSafeInteger(maxTimeoutSeconds) || maxTimeoutSeconds < 1) {
    throw new ToolsError('quote_invalid', `maxTimeoutSeconds ${String(maxTimeoutSeconds)}`)
  }
  const method = extra?.assetTransferMethod
  if (method !== undefined && method !== null && method !== 'cryptoTransfer') {
    throw new ToolsError('quote_invalid', `transfer method ${String(method)}, only cryptoTransfer`)
  }
  const feePayer = extra?.feePayer
  if (feePayer !== config.facilitator.feePayer) {
    throw new ToolsError(
      'quote_invalid',
      `fee payer ${String(feePayer)} is not the facilitator's ${config.facilitator.feePayer}`,
    )
  }
  return { amount: BigInt(amount), feePayer }
}

export function quoteFromResponse(endpoint: URL, response: Response): Quote {
  if (response.status !== 402) {
    throw new ToolsError(
      'provider_error',
      `expected 402 for an unpaid request, got ${response.status}`,
    )
  }
  const paymentRequired = decodeRequired(response)
  const requirements = selectRequirements(paymentRequired.accepts)
  const { amount, feePayer } = checkRequirements(requirements)
  return {
    endpoint: endpoint.toString(),
    network: HEDERA_TESTNET,
    asset: requirements.asset,
    amount,
    payTo: requirements.payTo,
    feePayer,
    maxTimeoutSeconds: requirements.maxTimeoutSeconds,
    paymentRequired,
    requirements,
  }
}

export async function quoteProvider(
  endpoint: string | URL,
  request: InferenceRequest,
  options: HttpOptions = {},
): Promise<Quote> {
  const url = resolveProvider(endpoint)
  const body = requestBody(request)
  const response = await postToProvider(url, body, {}, options)
  await response.body?.cancel()
  return quoteFromResponse(url, response)
}
