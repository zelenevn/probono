import { useEffect, useId, useState } from 'react'
import { Link } from 'react-router'
import { type Amount, formatAmount, formatMoney } from '../../shared/amount'
import { formatDayTime } from '../../shared/time'
import { ConfirmTransaction, useTransaction } from '../../shared/wallet/ConfirmTransaction'
import { formatHbar, type TransferIntent } from '../../shared/wallet/intents'
import { useWallet } from '../../shared/wallet/WalletProvider'
import { CheckList } from '../decisions/CheckList'
import type { GrantDetail } from '../grants/api'
import { fundingPassed } from '../grants/format'
import s from './Funding.module.css'
import { contributionAmount, missingOf, readiness } from './math'
import { useGrantHoldsUsdc, useNetwork, useWalletBalances } from './queries'
import { SwapStep } from './SwapStep'
import { type Gift, ThankYou } from './ThankYou'
import { checkTitle, useVerification, verificationError } from './verification'

/**
 * The grant page's way to give. While funding is open: fund it from the wallet, or let a donor
 * agent fund it. Once closed: when it closed, and the way to grants that still take gifts (a
 * transfer after the close would only be refunded).
 */
export function FundGrant({ grant }: { grant: GrantDetail }) {
  const [open, setOpen] = useState(false)
  const fundable = grant.status === 'open' && !fundingPassed(grant)
  if (!fundable) return <FundingClosed grant={grant} />
  return (
    <section className={`pb-card ${s.card} ${open ? '' : s.strip}`} aria-labelledby="fund">
      {!open ? (
        <>
          <div className={s.stripText}>
            <h2 id="fund" className="pb-card__title">
              Fund this grant
            </h2>
            <p className="pb-hint">
              Funding closes {formatDayTime(grant.fundingDeadline)}. USDC goes from your wallet
              straight to the grant account; if it falls short of its budget, your gift comes back.
            </p>
          </div>
          <div className={s.actions}>
            <button type="button" className="pb-btn pb-btn--primary" onClick={() => setOpen(true)}>
              Fund this grant
            </button>
            <Link className="pb-btn pb-btn--secondary" to="/agents#start">
              Fund through an agent
            </Link>
          </div>
        </>
      ) : (
        <>
          <div className="pb-card__header">
            <h2 id="fund" className="pb-card__title">
              Fund this grant
            </h2>
            <span className="pb-hint">Funding closes {formatDayTime(grant.fundingDeadline)}</span>
          </div>
          <FundingDialog grant={grant} onClose={() => setOpen(false)} />
        </>
      )}
    </section>
  )
}

function FundingClosed({ grant }: { grant: GrantDetail }) {
  const raised = formatAmount(grant.raised)
  const why =
    grant.status === 'active'
      ? `It raised ${raised} and the lab is now spending it on the plan.`
      : grant.status === 'closed'
        ? 'The work is done; money left unspent goes back to its donors.'
        : 'Its funding window has passed; a transfer now would only be refunded.'
  return (
    <section className={`pb-card ${s.card} ${s.strip}`} aria-labelledby="fund">
      <div className={s.stripText}>
        <h2 id="fund" className="pb-card__title">
          Funding closed {formatDayTime(grant.fundingClosedAt ?? grant.fundingDeadline)}
        </h2>
        <p className="pb-hint">{why}</p>
      </div>
      <div className={s.actions}>
        <Link className="pb-btn pb-btn--primary" to="/?status=open">
          Find an open grant
        </Link>
        <Link className="pb-btn pb-btn--secondary" to="/agents#start">
          Let an agent fund grants for you
        </Link>
      </div>
    </section>
  )
}

function FundingDialog({ grant, onClose }: { grant: GrantDetail; onClose: () => void }) {
  const verification = useVerification(grant.id, true)
  const [gift, setGift] = useState<Gift | null>(null)
  if (gift) {
    return (
      <section className={s.dialog} aria-label="Funding">
        <ThankYou grant={grant} gift={gift} />
        <p>
          <button type="button" className="pb-btn pb-btn--ghost pb-btn--sm" onClick={onClose}>
            Close
          </button>
        </p>
      </section>
    )
  }
  return (
    <section className={s.dialog} aria-label="Funding">
      <h3 className={s.step}>1. Check the request</h3>
      {verification.isPending ? (
        <p className="pb-hint">Reading the request checks…</p>
      ) : verification.isError ? (
        <div className={s.stack}>
          <p className="pb-error" role="alert">
            {verificationError(verification.error)} Funding stays closed until the checks can be
            read.
          </p>
          <p>
            <button
              type="button"
              className="pb-btn pb-btn--secondary pb-btn--sm"
              onClick={() => verification.refetch()}
            >
              Retry
            </button>
          </p>
        </div>
      ) : (
        <>
          <CheckList
            label="Request checks"
            checks={verification.data.checks.map((c) => ({ ...c, reason: null }))}
            keyOf={(c) => c.id}
            title={(c) => checkTitle(c.id)}
          />
          <p className="pb-hint">
            Checked {formatDayTime(verification.data.checkedAt)}. These checks confirm who posted
            the request, that the grant account can only pay out under the signer's rules, that the
            providers are listed, and that the budget matches the plan. They do not assess
            scientific merit: whether this request deserves your money is your decision.
          </p>
          {verification.data.passed ? (
            <Contribute grant={grant} onSent={setGift} />
          ) : (
            <p className="pb-error" role="alert">
              Funding is disabled: {failedChecks(verification.data.checks)} did not pass.
            </p>
          )}
        </>
      )}
      <p>
        <button type="button" className="pb-btn pb-btn--ghost pb-btn--sm" onClick={onClose}>
          Close
        </button>
      </p>
    </section>
  )
}

const failedChecks = (checks: Array<{ id: string; result: string }>) => {
  const failed = checks.filter((c) => c.result !== 'pass').map((c) => checkTitle(c.id))
  return failed.length > 0 ? failed.join(', ') : 'the request as a whole'
}

function Contribute({ grant, onSent }: { grant: GrantDetail; onSent: (gift: Gift) => void }) {
  const wallet = useWallet()
  const net = useNetwork()
  const inputId = useId()
  const missing = missingOf(grant.budget.value, grant.raised.value)
  const usdc = (value: bigint): Amount => ({ value, decimals: net.usdc.decimals, symbol: 'USDC' })
  const [text, setText] = useState(() => formatMoney(usdc(missing)).replace(/,/g, ''))
  const [touched, setTouched] = useState(false)
  const [reviewing, setReviewing] = useState(false)
  const balances = useWalletBalances(wallet.accountId, net.usdc.tokenId)
  // Start from what the wallet can give: the grant's shortfall, or the wallet's USDC if less.
  const held = balances.data?.usdc
  useEffect(() => {
    if (touched || held == null || held <= 0n || held >= missing) return
    const amount = { value: held, decimals: net.usdc.decimals, symbol: 'USDC' }
    setText(formatMoney(amount).replace(/,/g, ''))
  }, [touched, held, missing, net.usdc.decimals])
  const holds = useGrantHoldsUsdc(grant.grantAccount, net.usdc.tokenId)
  const tx = useTransaction()

  if (missing === 0n) {
    return <p className="pb-hint">The budget is fully raised; nothing more is needed.</p>
  }

  const amount = contributionAmount(text, missing, net.usdc.decimals)

  if (wallet.status !== 'connected' || !wallet.accountId) {
    return (
      <div className={s.stack}>
        <h3 className={s.step}>2. Connect your wallet</h3>
        {wallet.availability === 'unconfigured' ? (
          <p className="pb-hint">Wallet sign-in is not configured on this deployment.</p>
        ) : (
          <p>
            <button
              type="button"
              className="pb-btn pb-btn--primary"
              disabled={wallet.status === 'connecting'}
              onClick={() => void wallet.connect()}
            >
              {wallet.status === 'connecting' ? 'Connecting…' : 'Connect a Hedera wallet'}
            </button>
          </p>
        )}
        {wallet.error && <p className="pb-error">{wallet.error}</p>}
      </div>
    )
  }

  const intent: TransferIntent | null = amount.ok
    ? {
        kind: 'transfer',
        from: wallet.accountId,
        to: grant.grantAccount,
        token: {
          tokenId: net.usdc.tokenId,
          amount: amount.value.toString(),
          symbol: 'USDC',
          decimals: net.usdc.decimals,
        },
        memo: grant.id,
      }
    : null

  const opensGrant = holds.data === false
  const ready =
    balances.data && amount.ok ? readiness(balances.data, amount.value, opensGrant) : null

  return (
    <div className={s.stack}>
      <h3 className={s.step}>2. Choose the amount</h3>
      <div className="pb-field">
        <label className="pb-label" htmlFor={inputId}>
          Amount
        </label>
        <div className="pb-input-group">
          <input
            id={inputId}
            className="pb-input pb-input--mono"
            inputMode="decimal"
            autoComplete="off"
            value={text}
            disabled={tx.phase === 'signing' || tx.phase === 'sent'}
            onChange={(e) => {
              setText(e.target.value)
              setTouched(true)
              setReviewing(false)
            }}
          />
          <span className="pb-input-affix">USDC</span>
        </div>
        <p className="pb-hint">
          The grant still needs {formatAmount(usdc(missing))} of its {formatAmount(grant.budget)}{' '}
          budget; you can give up to that.
        </p>
        {!amount.ok && <p className="pb-error">{amount.error}</p>}
      </div>

      <h3 className={s.step}>3. Your wallet</h3>
      <WalletFacts accountId={wallet.accountId} balances={balances} usdc={usdc} />
      {holds.isError && (
        <p className="pb-hint">
          Could not read whether the grant account already holds USDC.{' '}
          <button
            type="button"
            className="pb-btn pb-btn--ghost pb-btn--sm"
            onClick={() => holds.refetch()}
          >
            Retry
          </button>
        </p>
      )}
      {opensGrant && (
        <p className="pb-notice" role="note">
          This is the first contribution to this grant: your transfer opens the grant account to
          USDC, which costs you about 1.2 HBAR in fees on top of the amount.
        </p>
      )}

      {ready && !ready.ok && (
        <ReadinessProblem
          reason={ready.reason}
          feeTinybar={ready.feeTinybar}
          short={
            amount.ok && balances.data?.usdc != null ? amount.value - balances.data.usdc : null
          }
          usdc={usdc}
        />
      )}
      {ready && !ready.ok && ready.reason === 'short-usdc' && balances.data && amount.ok && (
        <SwapStep
          wallet={balances.data}
          shortUsdc={amount.value - (balances.data.usdc ?? 0n)}
          onSwapped={() => void balances.refetch()}
        />
      )}

      <h3 className={s.step}>4. Send</h3>
      {intent && ready?.ok && (reviewing || tx.phase !== 'review') ? (
        <ConfirmTransaction
          intent={intent}
          why="Sends USDC from your account to the grant account. The memo names the grant, so anyone can see what the money is for."
          phase={tx.phase}
          error={tx.error}
          tx={tx.tx}
          onConfirm={() => {
            const from = wallet.accountId
            const sent = amount.ok ? usdc(amount.value) : null
            void tx.send(intent).then((result) => {
              if (result && from && sent) onSent({ txId: result.transactionId, amount: sent, from })
            })
          }}
          onCancel={() => {
            tx.reset()
            setReviewing(false)
          }}
        />
      ) : (
        <p>
          <button
            type="button"
            className="pb-btn pb-btn--primary"
            disabled={!intent || !ready?.ok}
            onClick={() => setReviewing(true)}
          >
            Review the transfer
          </button>
        </p>
      )}
      <p className="pb-hint">
        Unused money comes back. If the grant does not reach its budget by the funding deadline, or
        ends with money unspent, or your transfer arrives above the budget, the policy signer
        returns the unused part to the account it came from.
      </p>
    </div>
  )
}

function WalletFacts({
  accountId,
  balances,
  usdc,
}: {
  accountId: string
  balances: ReturnType<typeof useWalletBalances>
  usdc: (v: bigint) => Amount
}) {
  if (balances.isPending)
    return <p className="pb-hint">Reading your balances on the Mirror Node…</p>
  if (balances.isError)
    return (
      <p className="pb-error" role="alert">
        Could not read the balances of {accountId}: {balances.error.message}{' '}
        <button
          type="button"
          className="pb-btn pb-btn--ghost pb-btn--sm"
          onClick={() => balances.refetch()}
        >
          Retry
        </button>
      </p>
    )
  const b = balances.data
  return (
    <dl className="pb-facts">
      <div>
        <dt>Account</dt>
        <dd className="mono">{accountId}</dd>
      </div>
      <div>
        <dt>HBAR</dt>
        <dd className="pb-numeric">{formatHbar(b.tinybar.toString())}</dd>
      </div>
      <div>
        <dt>USDC</dt>
        <dd className="pb-numeric">
          {b.usdc === null ? 'Not associated with USDC' : formatAmount(usdc(b.usdc))}
        </dd>
      </div>
    </dl>
  )
}

function ReadinessProblem({
  reason,
  feeTinybar,
  short,
  usdc,
}: {
  reason: 'not-associated' | 'short-usdc' | 'short-hbar'
  feeTinybar: bigint
  short: bigint | null
  usdc: (v: bigint) => Amount
}) {
  const text =
    reason === 'not-associated'
      ? 'Your account is not associated with USDC, so it holds none to send. Associate USDC in your wallet, then get USDC (or swap HBAR for it once associated).'
      : reason === 'short-usdc'
        ? `Your account has ${short !== null ? formatAmount(usdc(short)) : 'too little USDC'} less than this amount. Lower the amount, or swap HBAR for USDC below.`
        : `Keep at least ${formatHbar(feeTinybar.toString())} on the account for the fees.`
  return (
    <p className="pb-error" role="alert">
      {text}
    </p>
  )
}
