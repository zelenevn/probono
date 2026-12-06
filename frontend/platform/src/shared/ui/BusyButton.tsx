import type { ButtonHTMLAttributes, ReactNode } from 'react'

type Props = ButtonHTMLAttributes<HTMLButtonElement> & {
  /** While true: a spinner and `busyLabel`, `aria-busy`, and clicks do nothing. */
  busy: boolean
  /** What the button waits for, ending in "…": "Confirm in your wallet…", "Waiting for the model…". */
  busyLabel: ReactNode
}

/**
 * A pb-btn that starts a wait: a wallet signature or transaction, a model's answer, the web runner.
 * While busy it shows a spinner and `busyLabel`, keeps its width (components.css stacks both
 * labels in one cell) and ignores clicks, double clicks and Enter in its form. It stays focusable
 * (aria-disabled rather than disabled), so keyboard and screen reader users keep their place and
 * hear the busy label. Pass `disabled` only for reasons other than the wait.
 */
export function BusyButton({
  busy,
  busyLabel,
  children,
  onClick,
  type = 'button',
  'aria-disabled': ariaDisabled,
  ...rest
}: Props) {
  return (
    <button
      {...rest}
      type={type}
      aria-busy={busy || undefined}
      aria-disabled={busy || ariaDisabled || undefined}
      onClick={(event) => {
        // Cancelling the click also stops a submit button from submitting its form.
        if (busy) event.preventDefault()
        else onClick?.(event)
      }}
    >
      <span className="pb-btn__stack">
        <span className="pb-btn__face" aria-hidden={busy || undefined}>
          {children}
        </span>
        <span className="pb-btn__face pb-btn__face--busy" aria-hidden={!busy || undefined}>
          <span className="pb-spinner" aria-hidden="true" />
          {busyLabel}
        </span>
      </span>
    </button>
  )
}
