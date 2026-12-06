import { useCallback, useState } from 'react'
import { hashscanTransaction } from '../explorer'
import { toDisplayTxId } from '../txid'
import { BusyButton } from '../ui/BusyButton'
import { ExtLink } from '../ui/ExtLink'
import { describeIntent, type ExecutedTransaction, type TransactionIntent } from './intents'
import { useWallet } from './WalletProvider'

export type TxPhase = 'review' | 'signing' | 'sent' | 'failed'

/**
 * Review-then-sign for one transaction: the person sees what will be signed (kind, amounts,
 * recipient) and only then opens the wallet. `onSent` runs with the transaction ID.
 */
export function useTransaction(onSent?: (tx: ExecutedTransaction) => void) {
  const wallet = useWallet()
  const [phase, setPhase] = useState<TxPhase>('review')
  const [error, setError] = useState<string | null>(null)
  const [tx, setTx] = useState<ExecutedTransaction | null>(null)

  const send = useCallback(
    async (intent: TransactionIntent) => {
      setPhase('signing')
      setError(null)
      try {
        const result = await wallet.execute(intent)
        setTx(result)
        setPhase('sent')
        onSent?.(result)
        return result
      } catch (cause) {
        setError(walletError(cause))
        setPhase('failed')
        return null
      }
    },
    [wallet, onSent],
  )
  const reset = useCallback(() => {
    setPhase('review')
    setError(null)
    setTx(null)
  }, [])
  return { phase, error, tx, send, reset }
}

/** The busy label of a button waiting for the wallet to sign or send. */
export const WALLET_BUSY = 'Confirm in your wallet…'

/** A short reason for a wallet failure the person can act on. */
export function walletError(cause: unknown): string {
  const text = cause instanceof Error ? cause.message : String(cause)
  if (/reject|denied|cancel|declin/i.test(text))
    return 'You declined in the wallet. Nothing was sent.'
  if (/INSUFFICIENT_PAYER_BALANCE|INSUFFICIENT_ACCOUNT_BALANCE/.test(text))
    return 'Not enough HBAR to pay for this transaction.'
  if (/INSUFFICIENT_TOKEN_BALANCE/.test(text)) return 'Not enough of the token on this account.'
  if (/TOKEN_NOT_ASSOCIATED/.test(text))
    return 'An account in this transfer is not associated with the token.'
  if (/INVALID_SIGNATURE/.test(text)) return "The wallet's key cannot sign for this account."
  return text || 'The wallet did not complete the transaction.'
}

/** The confirmation card: rows from `describeIntent`, the sign button, and the outcome. */
export function ConfirmTransaction({
  intent,
  why,
  phase,
  error,
  tx,
  onConfirm,
  onCancel,
  confirmLabel = 'Sign in wallet',
}: {
  intent: TransactionIntent
  /** One sentence: why this is signed. */
  why: string
  phase: TxPhase
  error: string | null
  tx: ExecutedTransaction | null
  onConfirm: () => void
  onCancel?: () => void
  confirmLabel?: string
}) {
  const { title, rows } = describeIntent(intent)
  return (
    <section
      className="pb-card pb-card--boxed"
      aria-live="polite"
      data-testid="confirm-transaction"
    >
      <p className="pb-eyebrow">You are about to sign</p>
      <h3 className="pb-title">{title}</h3>
      <p className="pb-hint">{why}</p>
      <dl className="pb-facts">
        {rows.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd className="mono">{value}</dd>
          </div>
        ))}
      </dl>
      {phase === 'sent' && tx && (
        <p className="pb-notice" data-tone="success">
          Sent:{' '}
          <ExtLink href={hashscanTransaction(tx.transactionId)}>
            {toDisplayTxId(tx.transactionId)}
          </ExtLink>
        </p>
      )}
      {phase === 'failed' && error && (
        <p className="pb-error" role="alert">
          {error}
        </p>
      )}
      {phase !== 'sent' && (
        <p>
          <BusyButton
            className="pb-btn pb-btn--primary"
            busy={phase === 'signing'}
            busyLabel={WALLET_BUSY}
            onClick={onConfirm}
          >
            {phase === 'failed' ? 'Try again' : confirmLabel}
          </BusyButton>{' '}
          {onCancel && phase !== 'signing' && (
            <button type="button" className="pb-btn pb-btn--ghost" onClick={onCancel}>
              Cancel
            </button>
          )}
        </p>
      )}
    </section>
  )
}
