import { useQuery } from '@tanstack/react-query'
import { z } from 'zod'
import {
  platformApiConfigured,
  platformUrl,
  ServiceError,
  serviceJson,
} from '../../integrations/platform'

// GET /requests/{grantId}/verification on the platform API: the four checks a person sees before
// funding a request in the browser. 404 unknown_grant when the platform has no such request.

export const CHECK_IDS = ['lab', 'grantKey', 'providers', 'budget'] as const
export type CheckId = (typeof CHECK_IDS)[number]

export const verification = z.object({
  grantId: z.string(),
  passed: z.boolean(),
  checkedAt: z.iso.datetime({ offset: true }),
  checks: z.array(
    z.object({ id: z.string(), result: z.enum(['pass', 'fail']), detail: z.string() }),
  ),
})
export type Verification = z.infer<typeof verification>

export const CHECK_TITLES: Record<CheckId, string> = {
  lab: "The lab's ENS name and account",
  grantKey: "The grant account pays out only with Probono's approval",
  providers: 'Providers in the plan',
  budget: 'Budget against the plan and live prices',
}

export const checkTitle = (id: string) => CHECK_TITLES[id as CheckId] ?? id

export const fetchVerification = (grantId: string, signal?: AbortSignal) =>
  serviceJson(platformUrl(`/requests/${encodeURIComponent(grantId)}/verification`), verification, {
    signal,
  })

export const isUnknownGrant = (error: unknown) =>
  error instanceof ServiceError && (error.code === 'unknown_grant' || error.status === 404)

export function useVerification(grantId: string, enabled: boolean) {
  return useQuery({
    queryKey: ['verification', grantId],
    queryFn: ({ signal }) => fetchVerification(grantId, signal),
    // Without a platform API the query fails at once with not_configured, shown with the reason.
    enabled,
    retry: (count, error) =>
      !isUnknownGrant(error) &&
      !(error instanceof ServiceError && error.code === 'not_configured') &&
      count < 1,
    staleTime: 60_000,
  })
}

/** A person-readable reason the checks could not be read. */
export function verificationError(error: unknown): string {
  if (!platformApiConfigured()) return 'Grant checks are not available on this site.'
  if (isUnknownGrant(error)) return 'There are no checks for this grant yet.'
  if (error instanceof ServiceError && error.status === 502)
    return 'The grant could not be checked just now. This is not your fault; try again.'
  if (error instanceof ServiceError && error.status === null)
    return 'The grant checks could not be reached.'
  return error instanceof Error ? error.message : 'The checks could not be read.'
}
