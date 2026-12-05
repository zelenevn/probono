import type { ReactNode } from 'react'

const ErrorIcon = () => (
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <circle cx="8" cy="8" r="7" fill="currentColor" />
    <path
      d="M8 4.5v4.2M8 11.2v.1"
      fill="none"
      stroke="var(--color-surface)"
      strokeWidth="1.8"
      strokeLinecap="round"
    />
  </svg>
)

export const describedBy = (controlId: string, error: string | undefined, hinted: boolean) =>
  [hinted ? `${controlId}-hint` : null, error ? `${controlId}-error` : null]
    .filter(Boolean)
    .join(' ') || undefined

/** Label, hint and error around one native control whose id is `id`. */
export function Field({
  id,
  label,
  hint,
  error,
  children,
}: {
  id: string
  label: string
  hint?: ReactNode
  error: string | undefined
  children: ReactNode
}) {
  return (
    <div className="pb-field">
      <label className="pb-label" htmlFor={id}>
        {label}
      </label>
      {children}
      {hint && (
        <p className="pb-hint" id={`${id}-hint`}>
          {hint}
        </p>
      )}
      {error && (
        <p className="pb-error" id={`${id}-error`}>
          <ErrorIcon />
          {error}
        </p>
      )}
    </div>
  )
}
