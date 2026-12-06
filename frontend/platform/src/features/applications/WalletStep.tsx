import { useId } from 'react'
import { BusyButton } from '../../shared/ui/BusyButton'
import { HashId } from '../../shared/ui/HashId'
import { useWallet } from '../../shared/wallet/WalletProvider'
import s from './Apply.module.css'

export const NO_PROJECT_ID = 'Wallet connection is not set up on this site'

const WalletIcon = () => (
  <svg viewBox="0 0 18 18" aria-hidden="true">
    <rect
      x="2"
      y="4.5"
      width="14"
      height="10"
      rx="2"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
    />
    <path
      d="M12 9.5h2M4.5 4.5l7-2.5"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
    />
  </svg>
)

/** Step 1 of an application: connect a Hedera wallet (HashPack, Kabila or Dropp on testnet). */
export function WalletStep({ body }: { body: string }) {
  const wallet = useWallet()
  const headingId = useId()
  const noteId = useId()
  const unconfigured = wallet.availability === 'unconfigured'
  const connecting = wallet.status === 'connecting'

  return (
    <section className="pb-card" aria-labelledby={headingId}>
      <div className={s.stepHead}>
        <span className={s.step} aria-hidden="true">
          1
        </span>
        <h2 id={headingId} className="pb-card__title">
          Connect your Hedera wallet
        </h2>
      </div>
      <p className={s.body}>{body}</p>
      {wallet.status === 'connected' && wallet.accountId ? (
        <div className={s.actions}>
          <p className={s.connected} role="status">
            Connected as <HashId value={wallet.accountId} label="connected account ID" />
          </p>
          <button
            type="button"
            className="pb-btn pb-btn--ghost pb-btn--sm"
            onClick={() => void wallet.disconnect()}
          >
            Disconnect
          </button>
        </div>
      ) : (
        <div className={s.actions}>
          <BusyButton
            className="pb-btn pb-btn--primary"
            busy={connecting}
            busyLabel="Connecting…"
            disabled={unconfigured}
            aria-describedby={unconfigured || wallet.error ? noteId : undefined}
            onClick={() => void wallet.connect()}
          >
            <WalletIcon />
            Connect wallet
          </BusyButton>
          <a
            className={`pb-ext ${s.small}`}
            href="https://www.hashpack.app/"
            target="_blank"
            rel="noreferrer"
          >
            Get HashPack
          </a>
          {unconfigured ? (
            <span className={s.note} id={noteId}>
              {NO_PROJECT_ID}.
            </span>
          ) : wallet.status === 'error' && wallet.error ? (
            <span className="pb-error" id={noteId} role="alert">
              {wallet.error}
            </span>
          ) : null}
        </div>
      )}
      {wallet.availability === 'mock' && (
        <p className={s.small}>
          <span className="pb-sample">Sample data</span> A sample wallet connects; nothing is signed
          for real.
        </p>
      )}
    </section>
  )
}
