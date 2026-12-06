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
  'config_invalid',
  'key_store_failed',
  'grant_unknown',
  'grant_key_invalid',
  'signer_unreachable',
  'signer_error',
  'signer_refused',
  'node_copies_differ',
  'transfer_mismatch',
  'fee_payer_mismatch',
  'valid_start_in_future',
  'validity_too_short',
  'policy_signature_missing',
  'unexpected_signature',
  'post_failed',
  'resolver_failed',
  'name_unresolved',
  'provider_not_active',
  'verification_required',
  'grant_not_open',
  'over_gap',
  'mandate_exceeded',
  'funding_failed',
  'funding_pending',
  'funding_unconfirmed',
  'donations_locked',
  'swap_quote_failed',
  'decision_unknown',
  'decision_not_ours',
  'decision_rejected',
  'decision_not_a_swap',
  'decision_stale',
  'decision_executed',
  'policy_changed',
  'swap_pending',
  'swap_limit_exceeded',
  'swap_failed',
  'swap_unconfirmed',
  'swaps_locked',
  'swap_unpublished',
  'platform_unreachable',
  'platform_error',
  'lab_delisted',
  'lab_name_mismatch',
  'lab_name_invalid',
  'lab_key_not_on_account',
  'names_not_from_ens',
  'ens_unavailable',
  'too_many_open_grants',
  'too_many_open_grants_for_lab',
  'too_many_grants_for_lab_today',
  'already_connected',
  'pairing_expired',
  'pairing_key_mismatch',
  'name_rejected',
  'indexer_error',
  'model_server_error',
  'decision_superseded',
  'decision_not_serve',
  'model_unavailable',
  'decision_changed',
  'apply_failed',
] as const

export type ToolsReasonCode = (typeof toolsReasonCodes)[number]

export class ToolsError extends Error {
  override name = 'ToolsError'
  readonly reason: ToolsReasonCode
  readonly detail: string
  readonly transactionId: string | undefined
  readonly amount: bigint | undefined

  constructor(
    reason: ToolsReasonCode,
    detail: string,
    options: { transactionId?: string; amount?: bigint; cause?: unknown } = {},
  ) {
    const suffix = options.transactionId ? ` (transaction ${options.transactionId})` : ''
    super(`${reason}: ${detail}${suffix}`, { cause: options.cause })
    this.reason = reason
    this.detail = detail
    this.transactionId = options.transactionId
    this.amount = options.amount
  }
}
