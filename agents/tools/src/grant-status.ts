import { clockOf, type Sleep } from './clock.ts'
import { ToolsError } from './errors.ts'
import type { GrantReader } from './list-requests.ts'
import type { GrantState, GrantView } from './signer-client.ts'

export const FUNDING_POLL_MS = 5_000

const waitingStates: readonly GrantState[] = ['awaiting_request', 'open']

export type FundingWait = { view: GrantView; settled: boolean; waitedMs: number }

export type FundingWaitDeps = GrantReader & {
  timeoutMs: number
  pollMs?: number
  now?: () => number
  sleep?: Sleep
}

export function awaitsFunding(view: GrantView): boolean {
  return waitingStates.includes(view.state)
}

function isTransient(error: unknown): boolean {
  return error instanceof ToolsError && error.reason === 'signer_unreachable'
}

export async function waitForFunding(grantId: string, deps: FundingWaitDeps): Promise<FundingWait> {
  if (!Number.isSafeInteger(deps.timeoutMs) || deps.timeoutMs < 0) {
    throw new ToolsError('request_invalid', 'the wait must be a whole number of milliseconds')
  }
  const { now, sleep } = clockOf(deps)
  const pollMs = deps.pollMs ?? FUNDING_POLL_MS
  const started = now()
  for (;;) {
    let view: GrantView | undefined
    try {
      view = await deps.grant(grantId)
    } catch (error) {
      if (!isTransient(error) || now() - started >= deps.timeoutMs) throw error
    }
    const waitedMs = now() - started
    if (view && (!awaitsFunding(view) || waitedMs >= deps.timeoutMs)) {
      return { view, settled: !awaitsFunding(view), waitedMs }
    }
    await sleep(Math.min(pollMs, deps.timeoutMs - waitedMs))
  }
}
