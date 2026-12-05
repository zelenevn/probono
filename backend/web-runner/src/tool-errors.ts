import { SignerAnswerError, ToolsError, type ToolsReasonCode } from '@probono/tools'
import { HttpError } from './errors.ts'

const unavailable: ReadonlySet<ToolsReasonCode> = new Set([
  'endpoint_invalid',
  'provider_unreachable',
  'provider_error',
  'signer_unreachable',
  'signer_error',
  'mirror_error',
  'resolver_failed',
  'paid_but_no_answer',
  'payment_failed',
  'payment_expired',
  'payment_invalid',
  'quote_invalid',
  'network_not_allowed',
  'asset_not_allowed',
  'node_copies_differ',
  'transfer_mismatch',
  'fee_payer_mismatch',
  'valid_start_in_future',
  'validity_too_short',
  'policy_signature_missing',
  'unexpected_signature',
  'grant_key_invalid',
])

const internal: ReadonlySet<ToolsReasonCode> = new Set([
  'config_invalid',
  'key_store_failed',
  'record_failed',
  'unexpected_error',
  'aborted',
])

const statusOf: Partial<Record<ToolsReasonCode, number>> = {
  name_unresolved: 404,
  grant_unknown: 404,
  provider_not_active: 409,
  grant_not_open: 409,
  signer_refused: 403,
}

const signerCode = /answered (\d{3}) ([a-z_]+)/
const limitCodes: ReadonlySet<string> = new Set([
  'too_many_open_grants',
  'too_many_open_grants_for_lab',
  'too_many_grants_for_lab_today',
])
const signerReadCodes: ReadonlySet<string> = new Set(['ens_unavailable', 'mirror_unavailable'])
const runnerSetupCodes: ReadonlySet<string> = new Set([
  'names_not_from_ens',
  'lab_key_not_on_account',
])
const labCodes: ReadonlySet<string> = new Set([
  'lab_delisted',
  'lab_name_mismatch',
  'lab_name_invalid',
])

function signerCodeOf(error: SignerAnswerError): string | undefined {
  return error.reason !== 'signer_error' ? error.reason : signerCode.exec(error.detail)?.[2]
}

function fromSigner(error: SignerAnswerError): HttpError {
  const code = signerCodeOf(error)
  if (code && limitCodes.has(code)) return new HttpError(429, code, error.detail)
  if (code && signerReadCodes.has(code)) return new HttpError(502, code, error.detail)
  if (code && runnerSetupCodes.has(code)) {
    return new HttpError(
      502,
      code,
      `the policy signer refused the web runner's request for a reason in the deployment's settings, not the lab's: ${error.detail}`,
    )
  }
  if (code && labCodes.has(code) && error.status >= 400 && error.status < 500) {
    return new HttpError(error.status, code, error.detail)
  }
  if (error.status === 401 || error.status === 403 || code === 'unauthorized') {
    return new HttpError(
      502,
      'signer_token_rejected',
      `the policy signer refused the web runner's own token; check POLICY_SIGNER_TOKEN in the web runner's configuration (${error.detail})`,
    )
  }
  return new HttpError(502, 'signer_error', error.detail)
}

export function toolsHttpError(error: ToolsError): HttpError {
  if (error instanceof SignerAnswerError) return fromSigner(error)
  if (error.reason === 'signer_refused') {
    return new HttpError(403, error.detail, `the policy signer refused: ${error.detail}`)
  }
  if (unavailable.has(error.reason)) return new HttpError(502, error.reason, error.detail)
  if (internal.has(error.reason)) return new HttpError(500, error.reason, error.detail)
  return new HttpError(statusOf[error.reason] ?? 422, error.reason, error.detail)
}

export function isToolsError(error: unknown): error is ToolsError {
  return error instanceof ToolsError
}
