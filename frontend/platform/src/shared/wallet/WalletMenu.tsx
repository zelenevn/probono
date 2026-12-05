import { useEffect, useId, useRef, useState } from 'react'
import { Link } from 'react-router'
import s from './WalletMenu.module.css'
import { useWallet } from './WalletProvider'

/** Connected account in the nav, with a small menu to disconnect. Renders nothing otherwise. */
export function WalletMenu() {
  const wallet = useWallet()
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const menuId = useId()

  useEffect(() => {
    if (!open) return
    const onPointer = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setOpen(false)
      buttonRef.current?.focus()
    }
    document.addEventListener('pointerdown', onPointer)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onPointer)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  if (wallet.status !== 'connected' || !wallet.accountId) return null

  return (
    <div className={s.root} ref={rootRef}>
      <button
        ref={buttonRef}
        type="button"
        className={`pb-btn pb-btn--secondary pb-btn--sm ${s.trigger}`}
        aria-expanded={open}
        aria-controls={menuId}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="pb-visually-hidden">Wallet connected: </span>
        <span className="mono">{wallet.accountId}</span>
        <svg viewBox="0 0 12 12" aria-hidden="true" className={s.chevron}>
          <path d="M3 4.5l3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.5" />
        </svg>
      </button>
      <div id={menuId} className={s.panel} hidden={!open}>
        <p className={s.meta}>
          Signed in with a Hedera wallet on <span className="mono">{wallet.network}</span>
        </p>
        <Link
          to="/donor/contributions"
          className="pb-btn pb-btn--secondary pb-btn--sm pb-btn--block"
          onClick={() => setOpen(false)}
        >
          My contributions
        </Link>
        <button
          type="button"
          className="pb-btn pb-btn--danger pb-btn--sm pb-btn--block"
          onClick={() => {
            setOpen(false)
            void wallet.disconnect()
          }}
        >
          Disconnect
        </button>
      </div>
    </div>
  )
}
