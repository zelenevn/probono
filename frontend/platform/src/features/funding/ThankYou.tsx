import { Link } from 'react-router'
import { type Amount, formatAmount } from '../../shared/amount'
import { hashscanTransaction } from '../../shared/explorer'
import { formatDayTime } from '../../shared/time'
import { toMirrorTxId } from '../../shared/txid'
import { ExtLink } from '../../shared/ui/ExtLink'
import { DonorNameOffer } from '../donor/DonorNameCard'
import g from '../donor/Giving.module.css'
import type { GrantDetail } from '../grants/api'

export type Gift = { txId: string; amount: Amount; from: string }

/** After the wallet sent the transfer: what was sent, what happens next, and a donor name. */
export function ThankYou({ grant, gift }: { grant: GrantDetail; gift: Gift }) {
  const sentId = toMirrorTxId(gift.txId)
  const accepted = grant.contributions.some((c) =>
    c.txIds?.some((id) => toMirrorTxId(id) === sentId),
  )
  return (
    <section className={g.thanks} aria-labelledby="thanks">
      <div className={g.thanksHead}>
        <p className="pb-eyebrow">Gift sent</p>
        <h3 id="thanks" className={g.thanksTitle}>
          Thank you
        </h3>
      </div>
      <p className={g.amount}>
        You sent <strong className="pb-numeric">{formatAmount(gift.amount)}</strong> to{' '}
        {grant.title}.
      </p>
      <p className={g.muted} role="status" aria-live="polite" data-testid="contribution-status">
        {accepted
          ? 'Received: your gift now shows on this grant.'
          : 'Waiting for your gift to show on this grant; this usually takes a few seconds.'}
      </p>
      <p className={g.links}>
        <ExtLink href={hashscanTransaction(gift.txId)}>Your transfer on HashScan</ExtLink>
        <Link to="/donor">Your giving</Link>
      </p>

      <h4 className={g.subhead}>What happens next</h4>
      <ol className={g.steps}>
        <li>
          <div>
            <strong>
              Funding closes {formatDayTime(grant.fundingDeadline)}, or sooner if the budget is
              reached
            </strong>
            <span>Other donors can add to the budget until then.</span>
          </div>
        </li>
        <li>
          <div>
            <strong>If the budget is reached, the lab does the work</strong>
            <span>Every model call it pays for, and the report, appear on this page.</span>
          </div>
        </li>
        <li>
          <div>
            <strong>If it is not, your money comes back</strong>
            <span>
              Short of its budget at the deadline, the grant returns your whole gift to{' '}
              <span className="mono">{gift.from}</span>. Money left unspent at the end comes back
              too, in proportion to what you gave.
            </span>
          </div>
        </li>
      </ol>

      <DonorNameOffer account={gift.from} grantId={grant.id} />
    </section>
  )
}
