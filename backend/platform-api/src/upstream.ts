export type UpstreamCode =
  | 'mirror_unavailable'
  | 'ens_unavailable'
  | 'signer_unavailable'
  | 'provider_unavailable'

export class UpstreamError extends Error {
  override name = 'UpstreamError'
  readonly code: UpstreamCode

  constructor(code: UpstreamCode, detail: string, options?: ErrorOptions) {
    super(detail, options)
    this.code = code
  }
}

export const DEFAULT_TIMEOUT_MS = 10_000

export async function fetchWithin(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit = {},
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<Response> {
  return fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
}
