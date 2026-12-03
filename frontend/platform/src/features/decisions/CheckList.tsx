import type { ReactNode } from 'react'

/** One recorded check: a donor agent's grant check or a treasury policy rule. */
export type CheckResult = {
  result: 'pass' | 'fail'
  detail: string
  reason: string | null
}

const PassIcon = () => (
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

const FailIcon = () => (
  <svg viewBox="0 0 14 14" aria-hidden="true">
    <path d="M4 4l6 6M10 4l-6 6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
  </svg>
)

/**
 * pb-checks: each result is spelled out ("Passed"/"Failed"), not shown by color alone.
 * Renders the records as they arrive; `keyOf` and `title` name each one.
 */
export function CheckList<T extends CheckResult>({
  checks,
  keyOf,
  title,
  label,
}: {
  checks: readonly T[]
  keyOf: (check: T) => string
  title: (check: T) => ReactNode
  label: string
}) {
  return (
    <ol className="pb-checks" aria-label={label}>
      {checks.map((c) => (
        <li key={keyOf(c)} className="pb-check" data-result={c.result}>
          <span className="pb-check__icon" aria-hidden="true">
            {c.result === 'pass' ? <PassIcon /> : <FailIcon />}
          </span>
          <p className="pb-check__title">
            {title(c)}{' '}
            <span className="pb-check__result">{c.result === 'pass' ? 'Passed' : 'Failed'}</span>
          </p>
          <p className="pb-check__detail">{c.detail}</p>
          {c.reason && <p className="pb-check__reason">{c.reason}</p>}
        </li>
      ))}
    </ol>
  )
}
