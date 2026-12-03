import { useState } from 'react'
import { CopyIcon, DoneIcon } from './icons'

/** pb-hashid: a monospace ID or hash with a copy button. */
export function HashId({ value, label, wrap }: { value: string; label: string; wrap?: boolean }) {
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      // Clipboard can be blocked; the value stays selectable.
    }
  }
  return (
    <span className={wrap ? 'pb-hashid pb-hashid--wrap' : 'pb-hashid'}>
      <span className="pb-hashid__value" title={value}>
        {value}
      </span>
      <button
        type="button"
        className="pb-hashid__copy"
        aria-label={`Copy ${label}`}
        data-copied={copied}
        onClick={copy}
      >
        <CopyIcon />
        <DoneIcon />
      </button>
    </span>
  )
}
