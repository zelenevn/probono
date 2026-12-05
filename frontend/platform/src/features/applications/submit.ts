import { env } from '../../integrations/env'
import type { ApplicationPayload } from './payload'

// ---------------------------------------------------------------------------------------------
// The ONE place that knows where applications go. The backend that receives, verifies and stores
// them is not decided yet; when it is, change this module and nothing else.
//
// Contract
//   Request:  POST <endpoint>, Content-Type: application/json, body = ApplicationPayload
//             { role: 'lab' | 'donor', form: Record<string, string>, message: string,
//               signatureMap: string (base64), accountId: '0.0.x' }
//   Success:  any 2xx. Optional JSON body { status?: string, id?: string }.
//             The platform Worker answers 202 { status: 'received', id } and stores nothing yet.
//   Failure:  any other status; an optional JSON body { error?: string, detail?: string }.
//
// Endpoint: VITE_PLATFORM_API_URL + /applications when set (cross-origin: the receiver must allow CORS for the
// platform origins), otherwise the platform Worker's /api/applications.
// ---------------------------------------------------------------------------------------------

export const applicationsEndpoint = (): string =>
  env.platformApiUrl ? `${env.platformApiUrl}/applications` : '/api/applications'

export type SubmitResult =
  | { ok: true; httpStatus: number; status: string; id: string | null }
  | { ok: false; httpStatus: number | null; error: string }

const str = (value: unknown) => (typeof value === 'string' && value ? value : null)

export async function submitApplication(
  payload: ApplicationPayload,
  options: { endpoint?: string; fetch?: typeof fetch; signal?: AbortSignal } = {},
): Promise<SubmitResult> {
  const doFetch = options.fetch ?? fetch
  let response: Response
  try {
    response = await doFetch(options.endpoint ?? applicationsEndpoint(), {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(payload),
      signal: options.signal,
    })
  } catch {
    return { ok: false, httpStatus: null, error: 'The application service could not be reached.' }
  }

  let body: Record<string, unknown> = {}
  try {
    const parsed: unknown = await response.json()
    if (parsed && typeof parsed === 'object') body = parsed as Record<string, unknown>
  } catch {
    // Not JSON: the status alone decides.
  }

  if (response.ok) {
    return {
      ok: true,
      httpStatus: response.status,
      status: str(body.status) ?? 'received',
      id: str(body.id),
    }
  }
  return {
    ok: false,
    httpStatus: response.status,
    error:
      str(body.detail) ?? str(body.error) ?? `The application service answered ${response.status}.`,
  }
}
