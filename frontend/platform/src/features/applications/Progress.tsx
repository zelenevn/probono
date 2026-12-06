import { Link } from 'react-router'
import type { ApplicationStatus } from './api'
import type { ApplicationRole } from './message'
import { ROLES } from './roles'
import s from './Status.module.css'

// The four steps every application goes through, shown at the top of the apply screen so a
// returning applicant sees at once where it stands. The same steps for the three roles; only
// the short line under each step differs.

export type ProgressState = 'done' | 'now' | 'next' | 'failed'

type StepCopy = { title: string; detail: Record<ApplicationRole, string> }

const STEPS: StepCopy[] = [
  {
    title: 'Connect wallet',
    detail: {
      lab: 'Your Hedera account signs',
      donor: 'Your Hedera account signs',
      provider: 'Your Hedera account signs',
    },
  },
  {
    title: 'Apply',
    detail: {
      lab: 'Your lab and its name',
      donor: 'Your giving and its name',
      provider: 'Gateway, models, payment account',
    },
  },
  {
    title: 'Review',
    detail: {
      lab: 'Your application is checked',
      donor: 'Your application is checked',
      provider: 'Your application is checked',
    },
  },
  {
    title: 'Name issued',
    detail: {
      lab: 'Work in the lab workspace',
      donor: 'Fund grants',
      provider: 'Listed in the directory',
    },
  },
]

const STATE_TEXT: Record<ProgressState, string> = {
  done: 'done',
  now: 'current step',
  next: 'not yet',
  failed: 'not approved',
}

/**
 * Where the applicant is: 0 connect, 1 apply, 2 review, 3 issued; `steps` holds each one's state.
 * An application that exists was signed by a wallet, so the first two steps are done even when
 * the wallet is not connected right now.
 */
export function progressStates(
  connected: boolean,
  status: ApplicationStatus | null,
): ProgressState[] {
  const at =
    status === 'name_issued'
      ? 4
      : status === 'submitted' || status === 'approved' || status === 'rejected'
        ? 2
        : connected
          ? 1
          : 0
  return STEPS.map((_, i) =>
    i < at ? 'done' : i === at ? (status === 'rejected' ? 'failed' : 'now') : 'next',
  )
}

const Check = () => (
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
)

/** Connect wallet · Apply · Review · Name issued, with the current step marked. */
export function Progress({
  role,
  connected,
  status,
}: {
  role: ApplicationRole
  connected: boolean
  status: ApplicationStatus | null
}) {
  const states = progressStates(connected, status)
  return (
    <ol className={s.progress} aria-label="Your progress">
      {STEPS.map((step, i) => {
        const state = states[i] ?? 'next'
        return (
          <li
            key={step.title}
            className={s.progressStep}
            data-state={state}
            aria-current={state === 'now' || state === 'failed' ? 'step' : undefined}
          >
            <span className={s.progressMark} aria-hidden="true">
              {state === 'done' ? <Check /> : state === 'failed' ? '!' : i + 1}
            </span>
            <span className={s.progressText}>
              <span className={s.progressTitle}>
                {step.title}
                <span className="pb-visually-hidden"> ({STATE_TEXT[state]})</span>
              </span>
              {i === STEPS.length - 1 && state === 'done' ? (
                <Link className={s.progressDetail} to={ROLES[role].browserPath}>
                  {step.detail[role]}
                </Link>
              ) : (
                <span className={s.progressDetail}>{step.detail[role]}</span>
              )}
            </span>
          </li>
        )
      })}
    </ol>
  )
}
