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
import type { SubmitReturn, SubmittedReturn } from './return-transfer.ts'
import type { PerKeyTurn } from './serialized.ts'

export type { SubmittedReturn } from './return-transfer.ts'

export const CLOSED_POST_HOLD_SECONDS = SETTLEMENT_WINDOW_SECONDS + MIRROR_CATCH_UP_SECONDS + 1
export const FAILURE_BACKOFF_SECONDS = [60, 120] as const
export const MAX_CONSECUTIVE_FAILURES = FAILURE_BACKOFF_SECONDS.length + 1
export const LEDGER_DISAGREEMENT_REPORT_SECONDS = 60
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
  needsOperator: (grantId: string) => NeedsOperatorReason[]
}

export function closingJob(deps: ClosingJobDeps): ClosingJob {
  const startsAt = deps.now() + deps.startupDelaySeconds
  const attempts = deps.confirmAttempts ?? DEFAULT_CONFIRM_ATTEMPTS
  const intervalMs = deps.confirmIntervalMs ?? DEFAULT_CONFIRM_INTERVAL_MS
  const holds = new Map<string, number>()
  const reported = new Map<string, string>()
  const failures = new Map<string, number>()
  const disagreeingSince = new Map<string, number>()
  const disagreementReported = new Set<string>()

  const heldUntil = (grantId: string): number | null => {
    const until = holds.get(grantId)
    if (until === undefined) return null
    if (deps.now() <= until) return until
    holds.delete(grantId)
    return null
  }

  const gaveUp = (grantId: string): boolean =>
    (failures.get(grantId) ?? 0) >= MAX_CONSECUTIVE_FAILURES

  const needsOperator = (grantId: string): NeedsOperatorReason[] =>
    gaveUp(grantId) ? ['return_failing'] : []

  const report = (grantId: string, reasons: NeedsOperatorReason[]): void => {
    const text = reasons.join(', ')
    if (reported.get(grantId) === text) return
    reported.set(grantId, text)
    if (text) deps.log(`${grantId} needs the operator: ${text}`)
  }

  const watchDisagreement = (grantId: string, ledger: GrantLedger): void => {
    if (ledger.checkHolds) {
      disagreeingSince.delete(grantId)
      disagreementReported.delete(grantId)
      return
    }
    const since = disagreeingSince.get(grantId) ?? deps.now()
    disagreeingSince.set(grantId, since)
    if (disagreementReported.has(grantId)) return
    if (deps.now() - since < LEDGER_DISAGREEMENT_REPORT_SECONDS) return
    disagreementReported.add(grantId)
    deps.log(
      `${grantId}: the transaction list and the balance still disagree after ${LEDGER_DISAGREEMENT_REPORT_SECONDS} s`,
    )
  }

  const shows = async (record: GrantRecord, seen: (ledger: GrantLedger) => boolean) => {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      await deps.wait(intervalMs)
      const ledger = await deps.loadLedger(record).catch(() => null)
      if (ledger && seen(ledger)) return true
    }
    return false
  }

  const countFailure = (record: GrantRecord, plannedReasons: NeedsOperatorReason[]): void => {
    const count = (failures.get(record.grantId) ?? 0) + 1
    failures.set(record.grantId, count)
    const backoff = FAILURE_BACKOFF_SECONDS[count - 1]
    if (backoff !== undefined) holds.set(record.grantId, deps.now() + backoff)
    else report(record.grantId, [...plannedReasons, ...needsOperator(record.grantId)])
  }

  const logSubmission = (record: GrantRecord, step: TransferStep, sent: SubmittedReturn) => {
    const outcome = sent.outcome === 'succeeded' ? 'succeeded' : `${sent.outcome}: ${sent.detail}`
    deps.log(
      `${record.grantId}: ${step.kind} return ${sent.transactionId} of ${step.total} ${outcome}`,
    )
  }

  const returnMoney = async (
    record: GrantRecord,
    step: TransferStep,
    plannedReasons: NeedsOperatorReason[],
  ): Promise<void> => {
    const submitted = await deps.submitReturn(record, step)
    logSubmission(record, step, submitted)
    if (submitted.outcome === 'failed') return countFailure(record, plannedReasons)
    if (submitted.outcome === 'succeeded') failures.delete(record.grantId)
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
    watchDisagreement(record.grantId, ledger)
    if (plan.step.action === 'transfer') await returnMoney(record, plan.step, plan.needsOperator)
    if (plan.step.action === 'post_closed') await postClosed(record, plan.step.message)
  }

  const runFor = async (record: GrantRecord): Promise<void> => {
    if (gaveUp(record.grantId) || heldUntil(record.grantId) !== null) return
    try {
      await deps.inTurn(record.grantId, () => step(record))
    } catch (error) {
      deps.log(`closing ${record.grantId} failed: ${errorMessage(error)}`)
    }
  }

  const tick = async (): Promise<void> => {
    if (deps.now() < startsAt) return
    try {
      for (const record of deps.grants()) await runFor(record)
    } catch (error) {
      deps.log(`closing run failed: ${errorMessage(error)}`)
    }
  }

  return { tick, heldUntil, needsOperator }
}

export function repeatEvery(
  task: () => Promise<void>,
  intervalMs: number,
  log: (line: string) => void = (line) => console.error(line),
): () => void {
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const run = async () => {
    await task().catch((error: unknown) => log(`closing run failed: ${errorMessage(error)}`))
    if (!stopped) timer = setTimeout(run, intervalMs)
  }
  timer = setTimeout(run, intervalMs)
  return () => {
    stopped = true
    clearTimeout(timer)
  }
}
