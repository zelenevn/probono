import { type KeyboardEvent, useEffect, useId, useRef, useState } from 'react'
import type { SignerState } from './api'
import { STATE_LABEL } from './parts'
import s from './Workspace.module.css'

export type GrantOption = { grantId: string; title: string; state: SignerState | undefined }

const TYPEAHEAD_MS = 700

const Chevron = () => (
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <path
      d="M4 6l4 4 4-4"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
)

const Check = () => (
  <svg viewBox="0 0 16 16" aria-hidden="true" className={s.switcherCheck}>
    <path
      d="M3.5 8.5l3 3 6-7"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
)

/**
 * The open grant's title, as a button that switches to another of the lab's grants. It says how
 * many grants there are and opens a list of them with their states. Keyboard: Enter, Space or the
 * arrows open it; in the list the arrows, Home and End move, typing jumps to a title, Enter or
 * Space picks, Escape and Tab close.
 */
export function GrantSwitcher({
  grants,
  value,
  onChange,
}: {
  grants: GrantOption[]
  value: string
  onChange: (grantId: string) => void
}) {
  const id = useId()
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(0)
  const rootRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const typed = useRef({ text: '', at: 0 })
  const selected = Math.max(
    0,
    grants.findIndex((g) => g.grantId === value),
  )
  const current = grants[selected]
  const optionId = (i: number) => `${id}-option-${i}`

  const show = (index = selected) => {
    setActive(index)
    setOpen(true)
  }
  const close = () => {
    setOpen(false)
    buttonRef.current?.focus()
  }
  const choose = (index: number) => {
    const grant = grants[index]
    if (grant && grant.grantId !== value) onChange(grant.grantId)
    close()
  }

  // Focus the list as it opens, and close it on a press anywhere else.
  useEffect(() => {
    if (!open) return
    listRef.current?.focus()
    const onPointer = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', onPointer)
    return () => document.removeEventListener('pointerdown', onPointer)
  }, [open])

  // Keep the active option in view in a long list.
  useEffect(() => {
    if (open)
      document.getElementById(`${id}-option-${active}`)?.scrollIntoView({ block: 'nearest' })
  }, [open, active, id])

  // The keys open the list on keydown, not through the button's click.
  const onButtonKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key)) {
      event.preventDefault()
      show()
    }
  }
  // Space picked an option and focus came back here: Firefox would click the button on keyup.
  const onButtonKeyUp = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === ' ') event.preventDefault()
  }

  const onListKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const last = grants.length - 1
    const typing = Date.now() - typed.current.at < TYPEAHEAD_MS
    const move = (index: number) => {
      event.preventDefault()
      setActive(Math.min(last, Math.max(0, index)))
    }
    if (event.key === 'ArrowDown') move(active + 1)
    else if (event.key === 'ArrowUp') move(active - 1)
    else if (event.key === 'Home' || event.key === 'PageUp') move(0)
    else if (event.key === 'End' || event.key === 'PageDown') move(last)
    else if (event.key === 'Enter' || (event.key === ' ' && !typing)) {
      event.preventDefault()
      choose(active)
    } else if (event.key === 'Escape' || event.key === 'Tab') {
      event.preventDefault()
      close()
    } else if (event.key.length === 1 && !event.altKey && !event.ctrlKey && !event.metaKey) {
      // Type-ahead: the next title starting with what was typed.
      const text = (typing ? typed.current.text : '') + event.key.toLowerCase()
      typed.current = { text, at: Date.now() }
      const from = text.length === 1 ? active + 1 : active
      for (let k = 0; k < grants.length; k++) {
        const i = (from + k) % grants.length
        if (grants[i]?.title.toLowerCase().startsWith(text)) {
          setActive(i)
          break
        }
      }
    }
  }

  if (!current) return null
  return (
    <div className={s.switcher} ref={rootRef}>
      <button
        ref={buttonRef}
        type="button"
        className={s.switcherButton}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? `${id}-list` : undefined}
        aria-labelledby={`${id}-caption ${id}-value`}
        data-testid="grant-switcher"
        onClick={() => (open ? close() : show())}
        onKeyDown={onButtonKey}
        onKeyUp={onButtonKeyUp}
      >
        <span className={s.switcherText}>
          <span id={`${id}-caption`} className={s.switcherCaption}>
            Your grants ({grants.length})
          </span>
          <span id={`${id}-value`} className={s.switcherValue}>
            {current.title}
          </span>
        </span>
        <span className={s.switcherIcon}>
          <Chevron />
        </span>
      </button>
      {open && (
        <div
          ref={listRef}
          id={`${id}-list`}
          className={s.switcherList}
          role="listbox"
          tabIndex={-1}
          aria-labelledby={`${id}-caption`}
          aria-activedescendant={optionId(active)}
          onKeyDown={onListKey}
        >
          {grants.map((g, i) => (
            // The listbox keeps focus and handles the keys (aria-activedescendant), as in the
            // ARIA select-only combobox pattern, so the options themselves take no focus.
            // biome-ignore lint/a11y/useKeyWithClickEvents: keys are handled by the listbox
            // biome-ignore lint/a11y/useFocusableInteractive: focus stays on the listbox
            <div
              key={g.grantId}
              id={optionId(i)}
              role="option"
              aria-selected={i === selected}
              data-active={i === active || undefined}
              className={s.switcherOption}
              onClick={() => choose(i)}
              onPointerMove={() => setActive(i)}
            >
              <span className={s.switcherOptionText}>
                <span className={s.switcherOptionTitle}>{g.title}</span>
                {g.state && (
                  <span className={s.chip} data-state={g.state}>
                    {STATE_LABEL[g.state]}
                  </span>
                )}
              </span>
              {i === selected && <Check />}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
