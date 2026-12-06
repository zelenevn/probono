import { CopyIcon, DoneIcon } from './icons'
import { useCopy } from './useCopy'

const ANNOUNCEMENT = { idle: '', copied: 'Copied', failed: 'Copy blocked, select the text instead' }

/** pb-hashid: a monospace ID or hash with a copy button. `display` shows a shorter form; the
 * full value stays in the tooltip and is what gets copied. */
export function HashId({
  value,
  label,
  wrap,
  display,
}: {
  value: string
  label: string
  wrap?: boolean
  display?: string
}) {
  const { state, copy } = useCopy()
  return (
    <span className={wrap ? 'pb-hashid pb-hashid--wrap' : 'pb-hashid'}>
      <span className="pb-hashid__value" title={value}>
        {display ?? value}
      </span>
      <button
        type="button"
        className="pb-hashid__copy"
        aria-label={`Copy ${label}`}
        data-copied={state === 'copied'}
        onClick={() => copy(value)}
      >
        <CopyIcon />
        <DoneIcon />
      </button>
      <span className="pb-visually-hidden" aria-live="polite">
        {ANNOUNCEMENT[state]}
      </span>
    </span>
  )
}
