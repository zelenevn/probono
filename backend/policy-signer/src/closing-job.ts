import type { GrantClosed } from '@probono/shared'
import { type NeedsOperatorReason, planClosing, type TransferStep, totalOf } from './closing.ts'
import { errorMessage } from './errors.ts'
import type { GrantLedger } from './grant-state.ts'
import type { GrantRecord } from './registry.ts'
import { LAPSE_SECONDS_ROUNDED_UP, type Reservation } from './reservations.ts'
import type { SubmitReturn, SubmittedReturn } from './return-transfer.ts'
import type { PerKeyTurn } from './serialized.ts'

export const CLOSED_POST_HOLD_SECONDS = LAPSE_SECONDS_ROUNDED_UP
export const FAILURE_BACKOFF_SECONDS = [60, 120] as const
export const MAX_CONSECUTIVE_FAILURES = FAILURE_BACKOFF_SECONDS.length + 1
export const LEDGER_DISAGREEMENT_REPORT_SECONDS = 60
const DEFAULT_CONFIRM_ATTEMPTS = 15
const DEFAULT_CONFIRM_INTERVAL_MS = 2_000
export const REGISTRY_READ_TIMEOUT_MS = 30_000

export type ClosingJobDeps = {
  grants: () => GrantRecord[] | Promise<GrantRecord[]>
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
  registryTimeoutMs?: number
}

export type ClosingJob = {
  tick: () => Promise<void>
  heldUntil: (grantId: string) => number | null
  needsOperator: (grantId: string) => NeedsOperatorReason[]
}

type GrantWatch = {
  heldUntil: number | null
  reported: string
  failures: number
  disagreeingSince: number | null
  disagreementReported: boolean
}

function freshWatch(): GrantWatch {
  return {
    heldUntil: null,
    reported: '',
    failures: 0,
    disagreeingSince: null,
    disagreementReported: false,
  }
}

export function closingJob(deps: ClosingJobDeps): ClosingJob {
  const startsAt = deps.now() + deps.startupDelaySeconds
  const attempts = deps.confirmAttempts ?? DEFAULT_CONFIRM_ATTEMPTS
  const intervalMs = deps.confirmIntervalMs ?? DEFAULT_CONFIRM_INTERVAL_MS
  const watches = new Map<string, GrantWatch>()

  const watchOf = (grantId: string): GrantWatch => {
    const existing = watches.get(grantId)
    if (existing) return existing
    const watch = freshWatch()
    watches.set(grantId, watch)
    return watch
  }

  const hold = (grantId: string, until: number): void => {
    watchOf(grantId).heldUntil = until
  }

  const heldUntil = (grantId: string): number | null => {
    const watch = watches.get(grantId)
    if (!watch || watch.heldUntil === null) return null
    if (deps.now() <= watch.heldUntil) return watch.heldUntil
    watch.heldUntil = null
    return null
  }

  const gaveUp = (grantId: string): boolean =>
    (watches.get(grantId)?.failures ?? 0) >= MAX_CONSECUTIVE_FAILURES

  const needsOperator = (grantId: string): NeedsOperatorReason[] =>
    gaveUp(grantId) ? ['return_failing'] : []

  const report = (grantId: string, reasons: readonly NeedsOperatorReason[]): void => {
    const watch = watchOf(grantId)
    const text = reasons.join(', ')
    if (watch.reported === text) return
    watch.reported = text
    if (text) deps.log(`${grantId} needs the operator: ${text}`)
  }

  const watchDisagreement = (grantId: string, ledger: GrantLedger): void => {
    const watch = watchOf(grantId)
    if (ledger.checkHolds) {
      watch.disagreeingSince = null
      watch.disagreementReported = false
      return
    }
    watch.disagreeingSince ??= deps.now()
    if (watch.disagreementReported) return
    if (deps.now() - watch.disagreeingSince < LEDGER_DISAGREEMENT_REPORT_SECONDS) return
    watch.disagreementReported = true
    deps.log(
      `${grantId}: the transaction list and the balance still disagree after ${LEDGER_DISAGREEMENT_REPORT_SECONDS} s`,
    )
  }

  const waitUntilLedgerShows = async (
    record: GrantRecord,
    seen: (ledger: GrantLedger) => boolean,
  ): Promise<boolean> => {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      await deps.wait(intervalMs)
      const ledger = await deps.loadLedger(record).catch(() => null)
      if (ledger && seen(ledger)) return true
    }
    return false
  }

  const countFailure = (grantId: string): void => {
    const watch = watchOf(grantId)
    watch.failures += 1
    const backoff = FAILURE_BACKOFF_SECONDS[watch.failures - 1]
    if (backoff !== undefined) hold(grantId, deps.now() + backoff)
  }

  const logSubmission = (record: GrantRecord, step: TransferStep, sent: SubmittedReturn) => {
    const outcome = sent.outcome === 'succeeded' ? 'succeeded' : `${sent.outcome}: ${sent.detail}`
    deps.log(
      `${record.grantId}: ${step.kind} return ${sent.transactionId} of ${totalOf(step.credits)} ${outcome}`,
    )
  }

  const returnShownOn = (transactionId: string) => (ledger: GrantLedger) =>
    ledger.returns.some((entry) => entry.transactionId === transactionId)

  const confirmReturn = async (record: GrantRecord, sent: SubmittedReturn): Promise<void> => {
    watchOf(record.grantId).failures = 0
    const shown = await waitUntilLedgerShows(record, returnShownOn(sent.transactionId))
    if (!shown) hold(record.grantId, sent.lapsesAt)
  }

  const returnMoney = async (record: GrantRecord, step: TransferStep): Promise<void> => {
    const sent = await deps.submitReturn(record, step)
    logSubmission(record, step, sent)
    switch (sent.outcome) {
      case 'succeeded':
        return confirmReturn(record, sent)
      case 'failed':
        return countFailure(record.grantId)
      case 'unknown':
        return hold(record.grantId, sent.lapsesAt)
    }
  }

  const postClosed = async (record: GrantRecord, message: GrantClosed): Promise<void> => {
    const holdUntil = deps.now() + CLOSED_POST_HOLD_SECONDS
    try {
      await deps.postClosed(message)
    } catch (error) {
      deps.log(`${record.grantId}: grant.closed outcome unknown: ${errorMessage(error)}`)
      return hold(record.grantId, holdUntil)
    }
    const shown = await waitUntilLedgerShows(record, (ledger) => ledger.closedPosted)
    if (!shown) hold(record.grantId, holdUntil)
  }

  const advanceGrant = async (record: GrantRecord): Promise<void> => {
    const ledger = await deps.loadLedger(record)
    const plan = planClosing(ledger, deps.reservations(record.grantId), deps.now())
    watchDisagreement(record.grantId, ledger)
    if (plan.step.action === 'transfer') await returnMoney(record, plan.step)
    if (plan.step.action === 'post_closed') await postClosed(record, plan.step.message)
    report(record.grantId, [...plan.needsOperator, ...needsOperator(record.grantId)])
  }

  const runFor = async (record: GrantRecord): Promise<void> => {
    if (gaveUp(record.grantId) || heldUntil(record.grantId) !== null) return
    try {
      await deps.inTurn(record.grantId, () => advanceGrant(record))
    } catch (error) {
      deps.log(`closing ${record.grantId} failed: ${errorMessage(error)}`)
    }
  }

  const readGrants = async (): Promise<GrantRecord[]> => {
    const limitMs = deps.registryTimeoutMs ?? REGISTRY_READ_TIMEOUT_MS
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`reading the registry took longer than ${limitMs} ms`)),
        limitMs,
      )
    })
    try {
      return await Promise.race([Promise.resolve().then(() => deps.grants()), late])
    } finally {
      clearTimeout(timer)
    }
  }

  const tick = async (): Promise<void> => {
    if (deps.now() < startsAt) return
    try {
      for (const record of await readGrants()) await runFor(record)
    } catch (error) {
      deps.log(`closing run failed: ${errorMessage(error)}`)
    }
  }

  return { tick, heldUntil, needsOperator }
}

export function repeatEvery(
  task: () => Promise<void>,
  intervalMs: number,
  log: (line: string) => void,
): () => void {
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const run = async () => {
    await task().catch((error: unknown) => log(`repeated run failed: ${errorMessage(error)}`))
    if (!stopped) timer = setTimeout(run, intervalMs)
  }
  timer = setTimeout(run, intervalMs)
  return () => {
    stopped = true
    clearTimeout(timer)
  }
}
