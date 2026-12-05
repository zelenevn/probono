export type Evidence = Record<string, unknown>

export type Step = {
  number: number
  title: string
  run: (evidence: Evidence) => Promise<Evidence | undefined>
}

export type StepStatus = 'passed' | 'failed' | 'blocked' | 'not_run'

export type StepReport = {
  number: number
  title: string
  status: StepStatus
  detail: string | null
  evidence: Evidence
  seconds: number
}

export class Blocked extends Error {
  override name = 'Blocked'
  readonly evidence: Evidence

  constructor(detail: string, evidence: Evidence = {}) {
    super(detail)
    this.evidence = evidence
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export async function runSteps(
  steps: readonly Step[],
  onReport: (report: StepReport) => void = () => {},
): Promise<StepReport[]> {
  const reports: StepReport[] = []
  let stopped = false
  for (const step of steps) {
    const evidence: Evidence = {}
    const base = { number: step.number, title: step.title }
    if (stopped) {
      reports.push({ ...base, status: 'not_run', detail: null, evidence, seconds: 0 })
      continue
    }
    const started = Date.now()
    const seconds = () => Math.round((Date.now() - started) / 1000)
    let report: StepReport
    try {
      const returned = await step.run(evidence)
      report = {
        ...base,
        status: 'passed',
        detail: null,
        evidence: { ...evidence, ...returned },
        seconds: seconds(),
      }
    } catch (error) {
      const blocked = error instanceof Blocked
      stopped = !blocked
      report = {
        ...base,
        status: blocked ? 'blocked' : 'failed',
        detail: messageOf(error),
        evidence: blocked ? { ...evidence, ...error.evidence } : evidence,
        seconds: seconds(),
      }
    }
    reports.push(report)
    onReport(report)
  }
  return reports
}
