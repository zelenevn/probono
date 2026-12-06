import { useEffect, useId, useRef, useState } from 'react'
import { Link } from 'react-router'
import { BusyButton } from '../ui/BusyButton'
import s from './WalletMenu.module.css'
import { useWallet } from './WalletProvider'

/**
 * The wallet in the nav: a Connect button, or the connected account with a menu for "Your
 * giving" and Disconnect. Renders nothing when wallet sign-in is not configured.
 */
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

  if (wallet.availability === 'unconfigured') return null
  if (wallet.status !== 'connected' || !wallet.accountId) {
    const busy = wallet.status === 'connecting'
    return (
      <div className={s.root}>
        <BusyButton
          className="pb-btn pb-btn--primary pb-btn--sm"
          busy={busy}
          busyLabel="Connecting…"
          aria-describedby={wallet.error ? `${menuId}-error` : undefined}
          onClick={() => void wallet.connect()}
        >
          Connect wallet
        </BusyButton>
        {wallet.error && (
          <p id={`${menuId}-error`} className={`pb-error ${s.error}`} role="alert">
            {wallet.error}
          </p>
        )}
      </div>
    )
  }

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
          Connected to Hedera <span className="mono">{wallet.network}</span>
        </p>
        <Link
          to="/donor"
          className="pb-btn pb-btn--secondary pb-btn--sm pb-btn--block"
          onClick={() => setOpen(false)}
        >
          Your giving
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
