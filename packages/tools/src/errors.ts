export const toolsReasonCodes = [
  'request_invalid',
  'endpoint_invalid',
  'provider_unreachable',
  'provider_error',
  'quote_invalid',
  'network_not_allowed',
  'asset_not_allowed',
  'over_max_amount',
  'payment_invalid',
  'payment_failed',
  'payment_expired',
  'paid_but_no_answer',
  'mirror_error',
  'payer_invalid',
  'record_failed',
  'aborted',
  'unexpected_error',
] as const

export type ToolsReasonCode = (typeof toolsReasonCodes)[number]

export class ToolsError extends Error {
  override name = 'ToolsError'
  readonly reason: ToolsReasonCode
  readonly detail: string
  readonly transactionId: string | undefined

  constructor(
    reason: ToolsReasonCode,
    detail: string,
    options: { transactionId?: string; cause?: unknown } = {},
  ) {
    const suffix = options.transactionId ? ` (transaction ${options.transactionId})` : ''
    super(`${reason}: ${detail}${suffix}`, { cause: options.cause })
    this.reason = reason
    this.detail = detail
    this.transactionId = options.transactionId
  }
}
