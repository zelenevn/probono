import type { ReactNode } from 'react'

export type Tone = 'neutral' | 'info' | 'accent' | 'success' | 'warning' | 'danger'

/** Grant states, payment states, application states and check results, each with its tone. */
const TONES: Record<string, Tone> = {
  open: 'info',
  active: 'accent',
  closed: 'neutral',
  refunded: 'neutral',
  authorised: 'info',
  settled: 'accent',
  matched: 'success',
  unmatched: 'warning',
  expired: 'neutral',
  invalid: 'danger',
  submitted: 'info',
  approved: 'accent',
  name_issued: 'success',
  rejected: 'danger',
  pass: 'success',
  fail: 'danger',
  delisted: 'danger',
}

const Icon = ({ tone }: { tone: Tone }) => {
  switch (tone) {
    case 'info':
      return (
        <svg viewBox="0 0 12 12" aria-hidden="true">
          <circle cx="6" cy="6" r="5" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <path
            d="M6 3.4V6l1.7 1.1"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
          />
        </svg>
      )
    case 'accent':
      return (
        <svg viewBox="0 0 12 12" aria-hidden="true">
          <circle cx="6" cy="6" r="5" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <circle cx="6" cy="6" r="2" fill="currentColor" />
        </svg>
      )
    case 'warning':
    case 'danger':
      return (
        <svg viewBox="0 0 12 12" aria-hidden="true">
          <circle cx="6" cy="6" r="6" fill="currentColor" />
          <path
            d="M6 3.2v3.3M6 8.6v.1"
            fill="none"
            stroke="var(--chip-bg)"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
        </svg>
      )
    default:
      return (
        <svg viewBox="0 0 12 12" aria-hidden="true">
          <circle cx="6" cy="6" r="6" fill="currentColor" />
          <path
            d="M3.4 6.2l1.7 1.7 3.5-3.6"
            fill="none"
            stroke="var(--chip-bg)"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      )
  }
}

const label = (status: string) => {
  const text = status.replace('_', ' ')
  return text.charAt(0).toUpperCase() + text.slice(1)
}

/** pb-chip. Pass a known status (`matched`, `open`, `name_issued`…) or an explicit tone. */
export function Chip({
  status,
  tone,
  children,
}: {
  status?: string
  tone?: Tone
  children?: ReactNode
}) {
  const t = tone ?? (status ? (TONES[status] ?? 'neutral') : 'neutral')
  return (
    <span className="pb-chip" data-tone={t}>
      <Icon tone={t} />
      {children ?? (status ? label(status) : null)}
    </span>
  )
}
