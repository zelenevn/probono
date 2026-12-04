import type { GrantClosed } from '@probono/shared'
import { type NeedsOperatorReason, planClosing, type TransferStep } from './closing.ts'
import { errorMessage } from './errors.ts'
import type { GrantLedger } from './grant-state.ts'
import type { GrantRecord } from './registry.ts'
import {
  MIRROR_CATCH_UP_SECONDS,
  type Reservation,
  SETTLEMENT_WINDOW_SECONDS,
} from './reservations.ts'
import type { SubmitReturn } from './return-transfer.ts'
import type { PerKeyTurn } from './serialized.ts'

export type { SubmittedReturn } from './return-transfer.ts'

export const CLOSED_POST_HOLD_SECONDS = SETTLEMENT_WINDOW_SECONDS + MIRROR_CATCH_UP_SECONDS + 1
const DEFAULT_CONFIRM_ATTEMPTS = 15
const DEFAULT_CONFIRM_INTERVAL_MS = 2_000

export type ClosingJobDeps = {
  grants: () => GrantRecord[]
  loadLedger: (record: GrantRecord) => Promise<GrantLedger>
  reservations: (grantId: string) => Reservation[]
  inTurn: PerKeyTurn
  submitReturn: SubmitReturn
  postClosed: (message: GrantClosed) => Promise<void>
  now: () => number
  wait: (ms: number) => Promise<void>
  log: (line: string) => void
  startupDelaySeconds: number
  confirmAttempts?: number
  confirmIntervalMs?: number
}

export type ClosingJob = {
  tick: () => Promise<void>
  heldUntil: (grantId: string) => number | null
}

export function closingJob(deps: ClosingJobDeps): ClosingJob {
  const startsAt = deps.now() + deps.startupDelaySeconds
  const attempts = deps.confirmAttempts ?? DEFAULT_CONFIRM_ATTEMPTS
  const intervalMs = deps.confirmIntervalMs ?? DEFAULT_CONFIRM_INTERVAL_MS
  const holds = new Map<string, number>()
  const reported = new Map<string, string>()

  const heldUntil = (grantId: string): number | null => {
    const until = holds.get(grantId)
    if (until === undefined) return null
    if (deps.now() <= until) return until
    holds.delete(grantId)
    return null
  }

  const report = (grantId: string, reasons: NeedsOperatorReason[]): void => {
    const text = reasons.join(', ')
    if (reported.get(grantId) === text) return
    reported.set(grantId, text)
    if (text) deps.log(`${grantId} needs the operator: ${text}`)
  }

  const shows = async (record: GrantRecord, seen: (ledger: GrantLedger) => boolean) => {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      await deps.wait(intervalMs)
      const ledger = await deps.loadLedger(record).catch(() => null)
      if (ledger && seen(ledger)) return true
    }
    return false
  }

  const returnMoney = async (record: GrantRecord, step: TransferStep): Promise<void> => {
    const submitted = await deps.submitReturn(record, step)
    deps.log(
      `${record.grantId}: ${step.kind} return ${submitted.transactionId} of ${step.total} ${submitted.outcome}`,
    )
    if (submitted.outcome === 'failed') return
    const onLedger = (ledger: GrantLedger) =>
      ledger.returns.some((entry) => entry.transactionId === submitted.transactionId)
    if (submitted.outcome === 'succeeded' && (await shows(record, onLedger))) return
    holds.set(record.grantId, submitted.lapsesAt)
  }

  const postClosed = async (record: GrantRecord, message: GrantClosed): Promise<void> => {
    const holdUntil = deps.now() + CLOSED_POST_HOLD_SECONDS
    try {
      await deps.postClosed(message)
    } catch (error) {
      deps.log(`${record.grantId}: grant.closed outcome unknown: ${errorMessage(error)}`)
      holds.set(record.grantId, holdUntil)
      return
    }
    if (!(await shows(record, (ledger) => ledger.closedPosted)))
      holds.set(record.grantId, holdUntil)
  }

  const step = async (record: GrantRecord): Promise<void> => {
    const ledger = await deps.loadLedger(record)
    const plan = planClosing(ledger, deps.reservations(record.grantId), deps.now())
    report(record.grantId, plan.needsOperator)
    if (plan.step.action === 'transfer') await returnMoney(record, plan.step)
    if (plan.step.action === 'post_closed') await postClosed(record, plan.step.message)
  }

  const tick = async (): Promise<void> => {
    if (deps.now() < startsAt) return
    for (const record of deps.grants()) {
      if (heldUntil(record.grantId) !== null) continue
      try {
        await deps.inTurn(record.grantId, () => step(record))
      } catch (error) {
        deps.log(`closing ${record.grantId} failed: ${errorMessage(error)}`)
      }
    }
  }

  return { tick, heldUntil }
}

export function repeatEvery(task: () => Promise<void>, intervalMs: number): () => void {
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const run = async () => {
    await task().catch(() => undefined)
    if (!stopped) timer = setTimeout(run, intervalMs)
  }
  timer = setTimeout(run, intervalMs)
  return () => {
    stopped = true
    clearTimeout(timer)
  }
}
