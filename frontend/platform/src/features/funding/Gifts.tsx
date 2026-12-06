import { Link } from 'react-router'
import { type Amount, formatAmount } from '../../shared/amount'
import { hashscanAccount, hashscanTransaction } from '../../shared/explorer'
import { QueryState } from '../../shared/QueryState'
import { formatDayTime } from '../../shared/time'
import { toDisplayTxId } from '../../shared/txid'
import { Chip } from '../../shared/ui/Chip'
import { ExtLink } from '../../shared/ui/ExtLink'
import { Page } from '../../shared/ui/Page'
import { useWallet } from '../../shared/wallet/WalletProvider'
import { grantPath } from '../grants/GrantCard'
import { useGrants } from '../grants/queries'
import { type MyGrantRow, type MyRefund, myContributions, totals } from './contributions'
import s from './Funding.module.css'
import { useNetwork } from './queries'

const KIND_TEXT: Record<NonNullable<MyRefund['kind']>, string> = {
  excess: 'Excess returned (above the budget or after funding closed)',
  expired: 'Returned: the grant expired short of its budget',
  unspent: 'Unspent share returned after the grant ended',
}

/** /donor/contributions: the connected wallet's contributions and refunds across all grants. */
export function MyContributionsPage() {
  const wallet = useWallet()
  return (
    <Page>
      <header className={s.stack}>
        <nav aria-label="Breadcrumb" className="pb-hint">
          <Link to="/donor">Donor</Link> / <span aria-current="page">My contributions</span>
        </nav>
        <h1 className="pb-title">My contributions</h1>
        <p className="pb-hint">
          USDC you sent from your wallet to grant accounts, and what came back. Read from the Hedera
          ledger through the Mirror Node, the same records every grant page uses.
        </p>
      </header>
      {wallet.status === 'connected' && wallet.accountId ? (
        <Contributions account={wallet.accountId} />
      ) : (
        <section className="pb-card">
          <p className="pb-hint">Connect your Hedera wallet to see what it gave and got back.</p>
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
        </section>
      )}
    </Page>
  )
}

function Contributions({ account }: { account: string }) {
  const query = useGrants()
  const net = useNetwork()
  const like: Amount = { value: 0n, decimals: net.usdc.decimals, symbol: 'USDC' }
  return (
    <QueryState query={query}>
      {(list) => {
        const rows = myContributions(list.grants, account)
        const sum = totals(rows, like)
        return (
          <section className={`pb-card ${s.stack}`} aria-labelledby="mine">
            <div className="pb-card__header">
              <h2 id="mine" className="pb-card__title">
                Account <ExtLink href={hashscanAccount(account)}>{account}</ExtLink>
              </h2>
              {rows.length > 0 && (
                <span className="pb-hint">
                  Gave {formatAmount(sum.gave)} · got back {formatAmount(sum.returned)}
                </span>
              )}
            </div>
            {list.liveError && (
              <p className="pb-error" role="alert">
                Live grants could not be read: {list.liveError}{' '}
                <button
                  type="button"
                  className="pb-btn pb-btn--ghost pb-btn--sm"
                  onClick={() => query.refetch()}
                >
                  Retry
                </button>
              </p>
            )}
            {rows.length === 0 ? (
              <div>
                <h3 className={s.step}>No contributions from this account yet</h3>
                <p className="pb-hint">
                  Open a grant that is raising funds and choose “Fund this grant”.{' '}
                  <Link to="/?status=open">Browse open grants</Link>
                </p>
              </div>
            ) : (
              <ul className={s.list}>
                {rows.map((r) => (
                  <li key={r.grantId}>
                    <GrantRow row={r} />
                  </li>
                ))}
              </ul>
            )}
            <p className="pb-hint">
              Unused money goes back to the account it came from: the policy signer returns excess
              at once, everything if a grant expires short of its budget, and the unspent share when
              a grant ends. Its returns carry the memo
              <span className="mono"> probono:return:&lt;kind&gt;:&lt;grant&gt;</span>.
            </p>
          </section>
        )
      }}
    </QueryState>
  )
}

function GrantRow({ row: r }: { row: MyGrantRow }) {
  return (
    <article className={s.grantRow}>
      <p className={s.rowHead}>
        <Link to={grantPath(r.grantId)}>{r.title}</Link> <Chip status={r.status} />
        {r.sample && <span className="pb-sample">Sample</span>}
      </p>
      <p className="pb-hint">
        Gave <strong className="pb-numeric">{formatAmount(r.gave)}</strong>
        {r.excess && ` · ${formatAmount(r.excess)} above the budget or late, due back`}
      </p>
      {r.txIds.length > 0 && (
        <ul className={s.txs} aria-label={`Contributions to ${r.grantId}`}>
          {r.txIds.map((id) => (
            <li key={id}>
              <ExtLink href={hashscanTransaction(id)}>{toDisplayTxId(id)}</ExtLink>
            </li>
          ))}
        </ul>
      )}
      {r.refunds.length > 0 && (
        <ul className={s.txs} aria-label={`Refunds from ${r.grantId}`}>
          {r.refunds.map((x) => (
            <li key={`${x.txId}/${x.amount.value}`}>
              <span className="pb-numeric">{formatAmount(x.amount)}</span> back ·{' '}
              {x.kind ? KIND_TEXT[x.kind] : 'Transfer back without a Probono return memo'} ·{' '}
              {formatDayTime(x.at)}
              {x.paidBy && ` · fee paid by ${x.paidBy}`}{' '}
              <ExtLink href={hashscanTransaction(x.txId)}>HashScan</ExtLink>
            </li>
          ))}
        </ul>
      )}
    </article>
  )
}
