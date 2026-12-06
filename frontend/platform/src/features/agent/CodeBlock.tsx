import { useId } from 'react'
import { CopyIcon, DoneIcon } from '../../shared/ui/icons'
import { useCopy } from '../../shared/ui/useCopy'
import s from '../applications/Status.module.css'

/**
 * A titled, copyable code block. `disabled` greys the buttons out (the content is not ready to use).
 */
export function CodeBlock({
  title,
  text,
  copyLabel = 'Copy',
  disabled = false,
}: {
  title: string
  text: string
  copyLabel?: string
  disabled?: boolean
}) {
  const titleId = useId()
  const { state, copy } = useCopy()
  return (
    <section className={s.codeBlock} aria-labelledby={titleId}>
      <div className={s.codeHead}>
        <p id={titleId} className={s.codeTitle}>
          {title}
        </p>
        <div className={s.codeActions}>
          <button
            type="button"
            className={`pb-btn pb-btn--secondary pb-btn--sm ${s.copy}`}
            disabled={disabled}
            onClick={() => copy(text)}
            aria-label={`${copyLabel} ${title}`}
          >
            {state === 'copied' ? <DoneIcon /> : <CopyIcon />}
            {state === 'copied' ? 'Copied' : copyLabel}
          </button>
        </div>
      </div>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable code must be reachable by keyboard */}
      <pre className={s.env} tabIndex={0}>
        {text}
      </pre>
      <p className={state === 'failed' ? 'pb-error' : 'pb-visually-hidden'} aria-live="polite">
        {state === 'failed'
          ? 'Copy blocked, select the text instead'
          : state === 'copied'
            ? `${title} copied`
            : ''}
      </p>
    </section>
  )
}
