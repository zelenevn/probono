import type { ReactNode } from 'react'
import { ServiceError } from '../../integrations/platform'
import { walletError } from '../../shared/wallet/ConfirmTransaction'
import { reasonText } from './plan'
import s from './Workspace.module.css'

// Small pieces every workspace step uses: the step frame, the "what you will sign" card for
// wallet message signatures, and the error line with the service's code and a retry.

export function Step({
  n,
  title,
  done,
  children,
}: {
  n: number
  title: string
  done?: boolean
  children: ReactNode
}) {
  return (
    <section className={`pb-card ${s.step}`} data-done={done || undefined} aria-label={title}>
      <div className={s.stepHead}>
        <span className={s.stepNo} aria-hidden="true">
          {done ? '✓' : n}
        </span>
        <h3 className="pb-card__title">{title}</h3>
      </div>
      {children}
    </section>
  )
}

/** Before a wallet message signature: what will be signed and why, then the button. */
export function SignCard({
  what,
  why,
  rows,
  busy,
  label,
  onSign,
}: {
  what: string
  why: string
  rows: Array<[string, string]>
  busy: boolean
  label: string
  onSign: () => void
}) {
  return (
    <div className={s.sign} data-testid="sign-card">
      <p className="pb-eyebrow">You are about to sign</p>
      <p className={s.signWhat}>{what}</p>
      <p className="pb-hint">{why}</p>
      {rows.length > 0 && (
        <dl className="pb-facts">
          {rows.map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd className="mono">{v}</dd>
            </div>
          ))}
        </dl>
      )}
      <p>
        <button type="button" className="pb-btn pb-btn--primary" disabled={busy} onClick={onSign}>
          {busy ? 'Confirm in your wallet…' : label}
        </button>
      </p>
    </div>
  )
}

/** A failed step: the service's code as is, in plain words, and a retry when it helps. */
export function Problem({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  if (!error) return null
  let text: string
  let code: string | null = null
  let detail: string | null = null
  if (error instanceof ServiceError) {
    code = error.code
    text = reasonText(error.code, error.status)
    detail = error.message && error.message !== text ? error.message : null
  } else {
    text = walletError(error)
  }
  return (
    <div className={s.problem} role="alert">
      <p className="pb-error">
        {code && <code className={s.code}>{code}</code>} {text}
      </p>
      {detail && <p className="pb-hint">{detail}</p>}
      {onRetry && (
        <button type="button" className="pb-btn pb-btn--ghost pb-btn--sm" onClick={onRetry}>
          Try again
        </button>
      )}
    </div>
  )
}
