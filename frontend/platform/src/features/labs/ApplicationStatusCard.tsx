import { useId } from 'react'
import { formatDayTime } from '../../shared/time'
import { Chip } from '../../shared/ui/Chip'
import { EnsName } from '../../shared/ui/EnsName'
import type { LabApplication } from './api'
import s from './Lab.module.css'

type StepState = 'done' | 'pending' | 'failed'
type Step = { key: string; title: string; state: StepState; detail: string; ens?: string }

function steps(app: LabApplication): Step[] {
  const submitted: Step = {
    key: 'submitted',
    title: 'Submitted',
    state: 'done',
    detail: `${formatDayTime(app.submittedAt)}, signed by ${app.ownerAccount}`,
  }
  if (app.status === 'rejected') {
    return [
      submitted,
      {
        key: 'rejected',
        title: 'Rejected',
        state: 'failed',
        detail: [app.rejectedAt && formatDayTime(app.rejectedAt), app.rejectionReason]
          .filter(Boolean)
          .join('. '),
      },
    ]
  }
  return [
    submitted,
    app.approvedAt
      ? { key: 'approved', title: 'Approved', state: 'done', detail: formatDayTime(app.approvedAt) }
      : { key: 'approved', title: 'Approval', state: 'pending', detail: 'Waiting for a reviewer.' },
    app.nameIssuedAt
      ? {
          key: 'issued',
          title: 'Name issued',
          state: 'done',
          detail: formatDayTime(app.nameIssuedAt),
          ens: app.ensName,
        }
      : {
          key: 'issued',
          title: 'Name',
          state: 'pending',
          detail: `${app.ensName} is issued after approval.`,
        },
  ]
}

const DotIcon = ({ state }: { state: StepState }) =>
  state === 'done' ? (
    <svg viewBox="0 0 14 14" aria-hidden="true">
      <path
        d="M3 7.3l2.6 2.6L11 4.4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  ) : state === 'failed' ? (
    <svg viewBox="0 0 14 14" aria-hidden="true">
      <path
        d="M4.2 4.2l5.6 5.6M9.8 4.2l-5.6 5.6"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
    </svg>
  ) : null

const STATE_TEXT: Record<StepState, string> = {
  done: 'Done',
  pending: 'Pending',
  failed: 'Failed',
}

/** Application status with its timeline: submitted → approved → name_issued, or rejected. */
export function ApplicationStatusCard({ application }: { application: LabApplication }) {
  const headingId = useId()
  return (
    <section className="pb-card" aria-labelledby={headingId}>
      <div className="pb-card__header">
        <h2 id={headingId} className="pb-card__title">
          Application status
        </h2>
        <Chip status={application.status} />
      </div>
      <ol className={s.timeline}>
        {steps(application).map((step) => (
          <li key={step.key} data-state={step.state}>
            <span className={s.dot} aria-hidden="true">
              <DotIcon state={step.state} />
            </span>
            <div className={s.stepBody}>
              <p className={s.stepTitle}>
                {step.title}
                <span className="pb-visually-hidden"> ({STATE_TEXT[step.state]})</span>
              </p>
              <p className={s.stepDetail}>{step.detail}</p>
              {step.ens && (
                <span className={s.stepEns}>
                  <EnsName name={step.ens} to={`/labs/${step.ens}`} />
                </span>
              )}
            </div>
          </li>
        ))}
      </ol>
    </section>
  )
}
