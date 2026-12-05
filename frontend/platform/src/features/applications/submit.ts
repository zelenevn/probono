import { ServiceError, serviceJson } from '../../integrations/platform'
import { applicationErrorText, applicationsBase, submitAnswer } from './api'
import type { ApplicationPayload } from './payload'

// The ONE place that sends an application.
//
// Contract (platform API and the platform Worker alike)
//   Request:  POST <applicationsBase()>, Content-Type: application/json, body = ApplicationPayload
//             { role: 'lab' | 'donor' | 'provider', form: Record<string, string>, message,
//               signatureMap (base64), accountId: '0.0.x' }
//   Success:  201 { id, status: 'submitted' }
//   Failure:  { error, detail } with the codes in api.ts (APPLICATION_ERRORS).
//
// Endpoint: VITE_PLATFORM_API_URL + /applications when set (cross-origin: the receiver allows CORS
// for the platform origins), otherwise the platform Worker's /api/applications.

export const applicationsEndpoint = applicationsBase

export type SubmitResult =
  | { ok: true; id: string; status: string }
  | { ok: false; httpStatus: number | null; code: string; error: string }

export async function submitApplication(
  payload: ApplicationPayload,
  options: { endpoint?: string; signal?: AbortSignal } = {},
): Promise<SubmitResult> {
  try {
    const answer = await serviceJson(options.endpoint ?? applicationsEndpoint(), submitAnswer, {
      method: 'POST',
      body: payload,
      signal: options.signal,
    })
    return { ok: true, id: answer.id, status: answer.status }
  } catch (error) {
    return {
      ok: false,
      httpStatus: error instanceof ServiceError ? error.status : null,
      code: error instanceof ServiceError ? error.code : 'unknown',
      error: applicationErrorText(error),
    }
  }
}
