export const PROVIDER_TIMEOUT_MS = 60_000

export type HttpOptions = {
  fetch?: typeof fetch
  timeoutMs?: number
  signal?: AbortSignal
}

export class RequestFailedError extends Error {
  override name = 'RequestFailedError'
}

export class RedirectRefusedError extends RequestFailedError {
  override name = 'RedirectRefusedError'
}

function isRedirectRefusal(error: unknown): boolean {
  const cause = error instanceof Error ? error.cause : undefined
  return cause instanceof Error && cause.message === 'unexpected redirect'
}

export function checkTimeout(timeoutMs: number): void {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new RangeError(`timeoutMs must be a positive integer, got ${timeoutMs}`)
  }
}

export async function fetchWithTimeout(
  url: URL | string,
  init: RequestInit,
  options: HttpOptions,
  defaultTimeoutMs: number,
): Promise<Response> {
  const { fetch: fetchImpl = fetch, timeoutMs = defaultTimeoutMs, signal } = options
  checkTimeout(timeoutMs)
  const timeout = AbortSignal.timeout(timeoutMs)
  try {
    return await fetchImpl(url, {
      ...init,
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
  } catch (error) {
    if (signal?.aborted) throw error
    if (isRedirectRefusal(error)) {
      throw new RedirectRefusedError(`request to ${url} was redirected`, { cause: error })
    }
    const outcome = timeout.aborted ? `timed out after ${timeoutMs} ms` : `failed: ${String(error)}`
    throw new RequestFailedError(`request to ${url} ${outcome}`, { cause: error })
  }
}
