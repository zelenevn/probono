import { useParams } from 'react-router'
import { formatAmount } from '../../shared/amount'
import { hashscanAccount, hashscanTransaction } from '../../shared/explorer'
import { PageHeader } from '../../shared/PageHeader'
import { QueryState } from '../../shared/QueryState'
import { StatusChip } from '../../shared/StatusChip'
import { toDisplayTxId } from '../../shared/txid'
import s from './grants.module.css'
import { useGrant } from './queries'

export function GrantPage() {
  const { grantId = '' } = useParams()
  const query = useGrant(grantId)

  return (
    <QueryState query={query}>
      {(grant) => (
        <>
          <PageHeader title={grant.title} lede={grant.task}>
            <p className="mono">
              {grant.lab.ensName} ·{' '}
              <a href={hashscanAccount(grant.grantAccount)}>grant account {grant.grantAccount}</a>
            </p>
          </PageHeader>

          <dl className={s.figures}>
            <div>
              <dt>Budget</dt>
              <dd>{formatAmount(grant.budget)}</dd>
            </div>
            <div>
              <dt>Raised</dt>
              <dd>{formatAmount(grant.raised)}</dd>
            </div>
            <div>
              <dt>Spent</dt>
              <dd>{formatAmount(grant.spent)}</dd>
            </div>
            <div>
              <dt>Refunded</dt>
              <dd>{formatAmount(grant.refunded)}</dd>
            </div>
            <div>
              <dt>Status</dt>
              <dd>{grant.status}</dd>
            </div>
          </dl>

          <section aria-labelledby="payments">
            <h2 id="payments">Payments</h2>
            {grant.payments.length === 0 ? (
              <p>No payments yet.</p>
            ) : (
              <table className={s.table}>
                <thead>
                  <tr>
                    <th>Provider</th>
                    <th>Model</th>
                    <th>Amount</th>
                    <th>Status</th>
                    <th>Transaction</th>
                  </tr>
                </thead>
                <tbody>
                  {grant.payments.map((p) => (
                    <tr key={p.txId}>
                      <td className="mono">{p.provider.ensName}</td>
                      <td>{p.model}</td>
                      <td>{formatAmount(p.amount)}</td>
                      <td>
                        <StatusChip status={p.status} />
                      </td>
                      <td>
                        <a className="mono" href={hashscanTransaction(p.txId)}>
                          {toDisplayTxId(p.txId)}
                        </a>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>

          <section aria-labelledby="report">
            <h2 id="report">Report</h2>
            {grant.report ? (
              <p>
                <a href={grant.report.url}>Open the final report</a>{' '}
                <span className="mono">sha256 {grant.report.sha256}</span>
              </p>
            ) : (
              <p>The lab hasn't published a report yet.</p>
            )}
          </section>
        </>
      )}
    </QueryState>
  )
}
