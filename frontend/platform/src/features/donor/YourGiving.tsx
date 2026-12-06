import { Link } from 'react-router'
import { type Amount, formatAmount } from '../../shared/amount'
import { hashscanAccount } from '../../shared/explorer'
import { QueryState } from '../../shared/QueryState'
import { ExtLink } from '../../shared/ui/ExtLink'
import { useWallet } from '../../shared/wallet/WalletProvider'
import l from '../decisions/layout.module.css'
import { myContributions, totals } from '../funding/contributions'
import { GiftList } from '../funding/Gifts'
import { useGrantsWithLedgers, useNetwork } from '../funding/queries'
import { DonorNameStatus } from './DonorNameCard'
import type { DonorName } from './donorName'
import g from './Giving.module.css'

const NAME_TEXT: Record<DonorName['state'], string> = {
  loading: '…',
  unknown: 'Unknown',
  none: 'None yet',
  review: 'Under review',
  issued: 'Issued',
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

/** /donor with a wallet connected: its gifts, what came back, and its donor name. */
export function YourGiving({ account, name }: { account: string; name: DonorName }) {
  const { list, grants, pending } = useGrantsWithLedgers()
  const net = useNetwork()
  const like: Amount = { value: 0n, decimals: net.usdc.decimals, symbol: 'USDC' }
  return (
    <QueryState query={list}>
      {(data) => {
        const rows = myContributions(grants, account)
        const sum = totals(rows, like)
        const raising = rows.filter((r) => r.status === 'open').length
        return (
          <section className={g.section} aria-labelledby="giving">
            <div className={g.sectionHead}>
              <h2 id="giving" className={g.sectionTitle}>
                Gifts from <ExtLink href={hashscanAccount(account)}>{account}</ExtLink>
              </h2>
              <span className={g.muted}>Read from the Hedera ledger</span>
            </div>
            <dl className={g.stats}>
              <div>
                <dt>Given</dt>
                <dd>
                  {formatAmount(sum.gave)} <small>to {plural(rows.length, 'grant')}</small>
                </dd>
              </div>
              <div>
                <dt>Came back</dt>
                <dd>
                  {formatAmount(sum.returned)}{' '}
                  <small>
                    {plural(
                      rows.reduce((n, r) => n + r.refunds.length, 0),
                      'refund',
                    )}
                  </small>
                </dd>
              </div>
              <div>
                <dt>Still raising</dt>
                <dd>
                  {raising} <small>{raising === 1 ? 'grant' : 'grants'} you gave to</small>
                </dd>
              </div>
              <div>
                <dt>Donor name</dt>
                <dd>
                  {NAME_TEXT[name.state]}{' '}
                  <small>
                    {name.state === 'issued' || name.state === 'review'
                      ? name.application.ensName
                      : 'Optional'}
                  </small>
                </dd>
              </div>
            </dl>
            {data.liveError && (
              <p className="pb-error" role="alert">
                Live grants could not be read: {data.liveError}{' '}
                <button
                  type="button"
                  className="pb-btn pb-btn--ghost pb-btn--sm"
                  onClick={() => list.refetch()}
                >
                  Retry
                </button>
              </p>
            )}
            <div className={l.cols}>
              <div className={l.main}>
                {rows.length > 0 ? (
                  <GiftList rows={rows} />
                ) : pending ? (
                  <p className={g.muted} role="status">
                    Reading the grants…
                  </p>
                ) : (
                  <div className={g.stack}>
                    <h3 className={g.subhead}>No gifts from this wallet yet</h3>
                    <p className={g.muted}>
                      Open a grant that is raising funds and choose “Fund this grant”.
                    </p>
                    <p>
                      <Link className="pb-btn pb-btn--primary" to="/?status=open">
                        See open grants
                      </Link>
                    </p>
                  </div>
                )}
              </div>
              <aside className={l.side} aria-label="Donor name and refunds">
                <DonorNameStatus name={name} />
                <section className="pb-card" aria-labelledby="refund-rules">
                  <h3 id="refund-rules" className="pb-card__title">
                    When money comes back
                  </h3>
                  <p className={g.muted}>
                    The policy signer returns unused money to the account it came from: excess at
                    once, everything if a grant expires short of its budget, and your share of what
                    is left when a grant ends. Its returns carry the memo
                    <span className="mono"> probono:return:&lt;kind&gt;:&lt;grant&gt;</span>.
                  </p>
                </section>
              </aside>
            </div>
          </section>
        )
      }}
    </QueryState>
  )
}

/** /donor without a wallet: connect, and how giving works in three steps. */
export function ConnectToGive() {
  const wallet = useWallet()
  return (
    <div className={l.cols}>
      <div className={l.main}>
        <section className={`pb-card pb-card--boxed ${g.stack}`} aria-labelledby="connect">
          <h2 id="connect" className="pb-card__title">
            Connect your wallet to see your giving
          </h2>
          <p className={g.muted}>
            Your gifts, refunds and donor name are read from the Hedera account you give from.
            Probono never holds your keys.
          </p>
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
      </div>
      <aside className={l.side} aria-label="How giving works">
        <section className={`pb-card ${g.stack}`} aria-labelledby="how-giving">
          <h2 id="how-giving" className="pb-card__title">
            How giving works
          </h2>
          <ol className={g.steps}>
            <li>
              <div>
                <strong>Pick an open grant</strong>
                <span>Read its plan and the checks on the request.</span>
              </div>
            </li>
            <li>
              <div>
                <strong>Send USDC from your wallet</strong>
                <span>It goes straight to the grant account. You confirm it in your wallet.</span>
              </div>
            </li>
            <li>
              <div>
                <strong>Follow it here</strong>
                <span>
                  Unused money comes back to you. The result is published on the grant page.
                </span>
              </div>
            </li>
          </ol>
          <p>
            <Link className="pb-btn pb-btn--secondary" to="/?status=open">
              See open grants
            </Link>
          </p>
        </section>
      </aside>
    </div>
  )
}
