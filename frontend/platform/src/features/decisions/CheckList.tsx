import type { ReactNode } from 'react'

export type CheckItem = {
  key: string
  title: ReactNode
  result: 'pass' | 'fail'
  detail: string
  reason?: string | null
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

/** pb-checks: each result is spelled out ("Passed"/"Failed"), not shown by color alone. */
export function CheckList({ items, label }: { items: CheckItem[]; label?: string }) {
  return (
    <ol className="pb-checks" aria-label={label}>
      {items.map((c) => (
        <li key={c.key} className="pb-check" data-result={c.result}>
          <span className="pb-check__icon" aria-hidden="true">
            {c.result === 'pass' ? <PassIcon /> : <FailIcon />}
          </span>
          <p className="pb-check__title">
            {c.title}{' '}
            <span className="pb-check__result">{c.result === 'pass' ? 'Passed' : 'Failed'}</span>
          </p>
          <p className="pb-check__detail">{c.detail}</p>
          {c.reason && <p className="pb-check__reason">{c.reason}</p>}
        </li>
      ))}
    </ol>
  )
}
