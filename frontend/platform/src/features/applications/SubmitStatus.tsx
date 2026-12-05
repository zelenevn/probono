import { useEffect, useRef } from 'react'
import { CopyIcon, DoneIcon } from '../../shared/ui/icons'
import { useCopy } from '../../shared/ui/useCopy'
import s from './Apply.module.css'
import { payloadText } from './payload'
import type { FlowState } from './useApplicationFlow'

const COPY_ANNOUNCEMENT = {
  idle: '',
  copied: 'Application copied',
  failed: 'Copy blocked, select the text instead',
}

const TITLES = {
  signing: 'Confirm the signature in your wallet…',
  submitting: 'Sending your signed application…',
  submitted: 'Application received',
  failed: 'Not sent',
} as const

/**
 * Where the signed application stands, and a "Copy application" button. Persistence and review
 * wait for the backend decision, so the copy lets an admin process an application by hand.
 */
export function SubmitStatus({ flow, onRetry }: { flow: FlowState; onRetry: () => void }) {
  const titleRef = useRef<HTMLParagraphElement>(null)
  const { state: copyState, copy } = useCopy()
  const { phase, payload, result } = flow

  // Move focus to the outcome so keyboard and screen reader users hear it.
  useEffect(() => {
    if (phase === 'submitted' || phase === 'failed') titleRef.current?.focus()
  }, [phase])

  if (phase === 'editing') return null
  const tone = phase === 'submitted' ? 'success' : phase === 'failed' ? 'danger' : undefined

  return (
    <div className={s.status} data-tone={tone} aria-live="polite">
      <p className={s.statusTitle} ref={titleRef} tabIndex={-1}>
        {TITLES[phase]}
      </p>
      {result?.ok && (
        <p className={s.statusFacts}>
          <span>
            Status: <span className="mono">{result.status}</span> (HTTP {result.httpStatus})
          </span>
          {result.id && (
            <span>
              Reference: <span className="mono">{result.id}</span>
            </span>
          )}
        </p>
      )}
      {phase === 'submitted' && (
        <p className={s.small}>
          A reviewer checks every application by hand for now. Keep a copy of your signed
          application until you hear back.
        </p>
      )}
      {phase === 'failed' && flow.error && (
        <p className="pb-error" role="alert">
          {flow.error}
        </p>
      )}
      {payload && (
        <>
          <details className={s.disclosure}>
            <summary>What you signed</summary>
            {/* biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable text must be reachable by keyboard */}
            <pre className={s.message} tabIndex={0}>
              {payload.message}
            </pre>
          </details>
          <div className={s.actions}>
            <button
              type="button"
              className={`pb-btn pb-btn--secondary pb-btn--sm ${s.copy}`}
              onClick={() => copy(payloadText(payload))}
            >
              {copyState === 'copied' ? <DoneIcon /> : <CopyIcon />}
              {copyState === 'copied' ? 'Copied' : 'Copy application'}
            </button>
            {phase === 'failed' && (
              <button type="button" className="pb-btn pb-btn--ghost pb-btn--sm" onClick={onRetry}>
                Edit and sign again
              </button>
            )}
          </div>
          <p
            className={copyState === 'failed' ? 'pb-error' : 'pb-visually-hidden'}
            aria-live="polite"
          >
            {COPY_ANNOUNCEMENT[copyState]}
          </p>
        </>
      )}
      {phase === 'failed' && !payload && (
        <div className={s.actions}>
          <button type="button" className="pb-btn pb-btn--ghost pb-btn--sm" onClick={onRetry}>
            Try again
          </button>
        </div>
      )}
    </div>
  )
}
