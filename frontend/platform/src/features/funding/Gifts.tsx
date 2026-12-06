import { Link } from 'react-router'
import { formatAmount } from '../../shared/amount'
import { hashscanTransaction } from '../../shared/explorer'
import { formatDayTime } from '../../shared/time'
import { toDisplayTxId } from '../../shared/txid'
import { Chip } from '../../shared/ui/Chip'
import { ExtLink } from '../../shared/ui/ExtLink'
import { grantPath } from '../grants/GrantCard'
import type { MyGrantRow, MyRefund } from './contributions'
import s from './Funding.module.css'

const KIND_TEXT: Record<NonNullable<MyRefund['kind']>, string> = {
  excess: 'Excess returned (above the budget or after funding closed)',
  expired: 'Returned: the grant expired short of its budget',
  unspent: 'Unspent share returned after the grant ended',
}

const STATUS_TEXT: Record<MyGrantRow['status'], string> = {
  open: 'Raising funds',
  active: 'Funded, work under way',
  closed: 'Ended',
  expired: 'Expired short of its budget',
}

/** The wallet's gifts, one row per grant: what it gave, the grant's state and what came back. */
export function GiftList({ rows }: { rows: MyGrantRow[] }) {
  return (
    <ul className={s.list} aria-label="Your gifts">
      {rows.map((r) => (
        <li key={r.grantId}>
          <GiftRow row={r} />
        </li>
      ))}
    </ul>
  )
}

function GiftRow({ row: r }: { row: MyGrantRow }) {
  return (
    <article className={s.grantRow}>
      <p className={s.rowHead}>
        <Link to={grantPath(r.grantId)}>{r.title}</Link> <Chip status={r.status} />
        {r.sample && <span className="pb-sample">Sample</span>}
      </p>
      <p className="pb-hint">
        Gave <strong className="pb-numeric">{formatAmount(r.gave)}</strong> ·{' '}
        {STATUS_TEXT[r.status]}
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
      {r.hasResult && (
        <p className={s.row}>
          <Link to={`${grantPath(r.grantId)}#report`}>Read the result</Link>
        </p>
      )}
    </article>
  )
}
