import { type ReactNode, useId } from 'react'
import { ServiceError } from '../../integrations/platform'
import { BusyButton } from '../../shared/ui/BusyButton'
import { WALLET_BUSY, walletError } from '../../shared/wallet/ConfirmTransaction'
import type { SignerState } from './api'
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

/** The busy label of a sign-and-upload button once the wallet has signed. */
export const UPLOADING = 'Uploading…'

/**
 * Before a wallet message signature: what will be signed and why, then the button. While `busy`
 * the button waits for the wallet, or says `busyLabel` once the wallet has signed.
 */
export function SignCard({
  what,
  why,
  rows,
  busy,
  busyLabel = WALLET_BUSY,
  label,
  onSign,
}: {
  what: string
  why: string
  rows: Array<[string, string]>
  busy: boolean
  busyLabel?: string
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
        <BusyButton
          className="pb-btn pb-btn--primary"
          busy={busy}
          busyLabel={busyLabel}
          onClick={onSign}
        >
          {label}
        </BusyButton>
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
    // The service's own words only when they add something to the plain sentence.
    const own = error.message?.trim().replace(/\.$/, '')
    detail = own && !text.toLowerCase().includes(own.toLowerCase()) ? error.message : null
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

export const STATE_LABEL: Record<SignerState, string> = {
  awaiting_request: 'Waiting for the request',
  open: 'Raising funds',
  active: 'Active',
  closed: 'Closed',
  expired: 'Expired',
}

/** The signer's grant state as a toned label; `data-state` keeps the raw value. */
export function StateChip({ state }: { state: SignerState | undefined }) {
  if (!state) return <span className={s.chip}>Reading…</span>
  return (
    <span className={s.chip} data-state={state} data-testid="signer-state">
      {STATE_LABEL[state]}
    </span>
  )
}

const CheckIcon = () => (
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

export type LineState = 'done' | 'now' | 'next' | 'failed'
const LINE_STATE_TEXT: Record<LineState, string> = {
  done: 'done',
  now: 'current step',
  next: 'next',
  failed: 'failed',
}

/** One step of a grant in a line: its mark, its name, a short fact and an optional link. */
export function StepLine({
  n,
  state,
  title,
  detail,
  action,
}: {
  n: number
  state: LineState
  title: string
  detail?: ReactNode
  action?: ReactNode
}) {
  return (
    <div className={s.line} data-state={state}>
      <span className={s.lineMark} aria-hidden="true">
        {state === 'done' ? <CheckIcon /> : state === 'failed' ? '!' : n}
      </span>
      <span className={s.lineText}>
        <strong>{title}</strong>
        <span className="pb-visually-hidden"> ({LINE_STATE_TEXT[state]})</span>
        {detail && <span className={s.lineDetail}>{detail}</span>}
      </span>
      {action && <span className={s.lineAction}>{action}</span>}
    </div>
  )
}

/** What the web runner is and what the wallet still signs, in three short facts. */
export function RunnerFacts() {
  const headingId = useId()
  return (
    <section className={s.facts} aria-labelledby={headingId}>
      <h2 id={headingId} className={s.factsTitle}>
        How the workspace works
      </h2>
      <dl className={s.factList}>
        <div>
          <dt>Calls need no signature</dt>
          <dd>
            Probono keeps a key for each grant opened here. It moves only that grant’s money, and
            only within the plan.
          </dd>
        </div>
        <div>
          <dt>Your lab key stays in the wallet</dt>
          <dd>The request and the result are published by your wallet, from your lab account.</dd>
        </div>
        <div>
          <dt>Your wallet signs five times</dt>
          <dd>
            Sign-in, specification, request, report, result. Each time the page first says what you
            sign and why.
          </dd>
        </div>
      </dl>
    </section>
  )
}
