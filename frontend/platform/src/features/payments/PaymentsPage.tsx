import { useQuery } from '@tanstack/react-query'
import { formatAmount } from '../../shared/amount'
import { hashscanAccount, hashscanTopic, hashscanTransaction } from '../../shared/explorer'
import { QueryState } from '../../shared/QueryState'
import { formatDayTime, formatTime } from '../../shared/time'
import { toDisplayTxId } from '../../shared/txid'
import { Chip } from '../../shared/ui/Chip'
import { EnsName } from '../../shared/ui/EnsName'
import { ExtLink } from '../../shared/ui/ExtLink'
import { HashId } from '../../shared/ui/HashId'
import { Page } from '../../shared/ui/Page'
import type { CheckedReceipt, MatchedPayment, ReceiptProblem } from './model'
import s from './PaymentsPage.module.css'
import { paymentsQuery } from './queries'
import type { PaymentsPage as Data } from './source'

const PROBLEMS: Record<ReceiptProblem, string> = {
  'no-payment': 'Names no settled payment to a provider',
  'wrong-provider': "The provider's ENS account was not the one paid",
  'wrong-amount': 'Amount differs from the payment',
  duplicate: 'An earlier receipt already matched this payment',
}

const minutes = (ms: number) => `${Math.round(ms / 60_000)} minutes`

export function PaymentsPage() {
  const query = useQuery(paymentsQuery)

  return (
    <Page className={s.page}>
      <div className={s.intro}>
        <h1 className="pb-title">Payments</h1>
        <p className={s.lede}>
          Every USDC payment to an approved provider, read live from the Hedera Mirror Node, with
          its receipt.
        </p>
        {query.data && (
          <p className={s.readAt}>
            Read from the Mirror Node at {formatTime(query.dataUpdatedAt, true)}. Refreshes every 5
            seconds.
          </p>
        )}
      </div>

      <QueryState query={query}>
        {(data) => (
          <>
            <PaymentsSection data={data} />
            <ReceiptsSection data={data} />
          </>
        )}
      </QueryState>
    </Page>
  )
}

function PaymentsSection({ data }: { data: Data }) {
  const { payments, accounts, windowMs } = data
  const count = (state: MatchedPayment['state']) => payments.filter((p) => p.state === state).length
  return (
    <section className={s.section} aria-labelledby="payments-heading">
      <div className={s.sectionHead}>
        <h2 id="payments-heading" className="pb-card__title">
          USDC payments
        </h2>
        {payments.length > 0 && (
          <p className={s.summary}>
            {payments.length} payments · {count('matched')} matched · {count('awaiting')} awaiting
            receipt · {count('unmatched')} unmatched
          </p>
        )}
      </div>
      {accounts.length === 0 ? (
        <div className={s.empty}>
          <h3 className="pb-card__title">No provider accounts to watch</h3>
          <p className={s.muted}>
            Payments are read for the <span className="mono">hedera.account</span> of each approved
            provider in ENS. No provider has one set right now.
          </p>
        </div>
      ) : payments.length === 0 ? (
        <div className={s.empty}>
          <h3 className="pb-card__title">No payments yet</h3>
          <p className={s.muted}>
            No USDC payment to{' '}
            {accounts.length === 1 ? 'the provider account' : 'provider accounts'}{' '}
            {accounts.map((a, i) => (
              <span key={a}>
                {i > 0 && ', '}
                <ExtLink className="pb-hash" href={hashscanAccount(a)}>
                  {a}
                </ExtLink>
              </span>
            ))}{' '}
            has settled. A payment shows here a few seconds after a lab pays for a call.
          </p>
        </div>
      ) : (
        <PaymentTable data={data} />
      )}
      <p className={s.note}>
        A receipt is awaited for {minutes(windowMs)} after the payment settles. With no valid
        receipt by then, the payment is unmatched.
      </p>
    </section>
  )
}

function PaymentTable({ data }: { data: Data }) {
  return (
    <div className={s.tableBox}>
      <table className={s.table}>
        <caption className="pb-visually-hidden">
          USDC payments to approved providers, newest first
        </caption>
        <thead>
          <tr>
            <th scope="col">Time</th>
            <th scope="col">Payer</th>
            <th scope="col">Payee</th>
            <th scope="col">Amount</th>
            <th scope="col">Receipt</th>
            <th scope="col">Transaction</th>
          </tr>
        </thead>
        <tbody>
          {data.payments.map((p) => (
            <PaymentRow key={p.txId} payment={p} data={data} />
          ))}
        </tbody>
      </table>
    </div>
  )
}

function PaymentRow({ payment: p, data }: { payment: MatchedPayment; data: Data }) {
  // An account can sit under several provider names. Show the active ones; fall back to the
  // delisted names only when no active provider uses the account.
  const all = data.namesByAccount[p.payee] ?? []
  const active = all.filter((n) => !n.delisted)
  const names = active.length > 0 ? active : all
  const displayId = toDisplayTxId(p.txId)
  return (
    <tr data-state={p.state}>
      <th scope="row" className={s.time}>
        {formatDayTime(p.consensusAt, true)}
      </th>
      <td data-label="Payer" className={s.nowrap}>
        {p.payer ? (
          <ExtLink className="pb-hash" href={hashscanAccount(p.payer)}>
            {p.payer}
          </ExtLink>
        ) : (
          <span className={s.muted}>Not shown</span>
        )}
      </td>
      <td data-label="Payee">
        <span className={s.stack}>
          {names.map((n) => (
            <EnsName key={n.name} name={n.name} unresolved={n.delisted} />
          ))}
          <ExtLink className="pb-hash" href={hashscanAccount(p.payee)}>
            {p.payee}
          </ExtLink>
        </span>
      </td>
      <td data-label="Amount" className={`${s.nowrap} pb-numeric`}>
        {formatAmount({
          value: p.amount,
          decimals: data.token.decimals,
          symbol: data.token.symbol,
        })}
      </td>
      <td data-label="Receipt">
        <span className={s.stack}>
          {p.state === 'matched' && <Chip status="matched" />}
          {p.state === 'awaiting' && <Chip tone="info">Awaiting receipt</Chip>}
          {p.state === 'unmatched' && <Chip status="unmatched" />}
          {p.receipt !== null && <span className={s.small}>Receipt #{p.receipt}</span>}
        </span>
      </td>
      <td data-label="Transaction">
        <span className={s.stack}>
          <HashId value={displayId} label={`transaction ID ${displayId}`} />
          <ExtLink className={s.small} href={hashscanTransaction(p.txId)}>
            HashScan
          </ExtLink>
        </span>
      </td>
    </tr>
  )
}

function ReceiptsSection({ data }: { data: Data }) {
  const { receipts, ignored, receiptTopic } = data
  return (
    <section className={s.section} aria-labelledby="receipts-heading">
      <div className={s.sectionHead}>
        <h2 id="receipts-heading" className="pb-card__title">
          Receipts
        </h2>
        <p className={s.summary}>
          From the receipt log, topic{' '}
          <ExtLink className="pb-hash" href={hashscanTopic(receiptTopic)}>
            {receiptTopic}
          </ExtLink>
          {ignored > 0 && (
            <>
              {' '}
              · {ignored} ignored {ignored === 1 ? 'message' : 'messages'}
            </>
          )}
        </p>
      </div>
      {receipts.length === 0 ? (
        <div className={s.empty}>
          <h3 className="pb-card__title">No receipts yet</h3>
          <p className={s.muted}>
            After each paid call, the provider posts a <span className="mono">usage.receipt</span>{' '}
            to this topic naming the payment, the model and the tokens used. None has been posted
            {ignored > 0 ? ' in a valid form' : ''} so far.
          </p>
        </div>
      ) : (
        <ReceiptTable data={data} />
      )}
      {ignored > 0 && (
        <p className={s.note}>
          Anyone can post to the topic. Messages that are not a valid{' '}
          <span className="mono">usage.receipt</span>, including other message types, are counted
          and ignored.
        </p>
      )}
    </section>
  )
}

function ReceiptTable({ data }: { data: Data }) {
  return (
    <div className={s.tableBox}>
      <table className={s.table}>
        <caption className="pb-visually-hidden">
          Usage receipts on the receipt log, newest first
        </caption>
        <thead>
          <tr>
            <th scope="col">Message</th>
            <th scope="col">Provider</th>
            <th scope="col">Call</th>
            <th scope="col">Amount</th>
            <th scope="col">Payment</th>
            <th scope="col">Check</th>
          </tr>
        </thead>
        <tbody>
          {data.receipts.map((r) => (
            <ReceiptRow key={r.sequence} receipt={r} data={data} />
          ))}
        </tbody>
      </table>
    </div>
  )
}

function ReceiptRow({ receipt: r, data }: { receipt: CheckedReceipt; data: Data }) {
  const { body } = r
  const displayId = toDisplayTxId(body.txId)
  return (
    <tr data-state={r.problem ? 'invalid' : 'matched'}>
      <th scope="row">
        <span className={s.stack}>
          <span className={s.seq}>#{r.sequence}</span>
          <span className={s.small}>{formatDayTime(r.consensusAt, true)}</span>
          <ExtLink className={s.small} href={hashscanTopic(data.receiptTopic)}>
            View topic
          </ExtLink>
        </span>
      </th>
      <td data-label="Provider">
        <EnsName name={body.provider} />
      </td>
      <td data-label="Call">
        <span className={s.stack}>
          <span>{body.model}</span>
          <span className={`${s.small} pb-numeric`}>
            {body.tokensIn.toLocaleString('en-US')} in · {body.tokensOut.toLocaleString('en-US')}{' '}
            out
          </span>
        </span>
      </td>
      <td data-label="Amount" className={`${s.nowrap} pb-numeric`}>
        {formatAmount({
          value: BigInt(body.amount),
          decimals: data.token.decimals,
          symbol: data.token.symbol,
        })}
      </td>
      <td data-label="Payment">
        <span className={s.stack}>
          <HashId value={displayId} label={`transaction ID ${displayId}`} />
          <ExtLink className={s.small} href={hashscanTransaction(body.txId)}>
            HashScan
          </ExtLink>
        </span>
      </td>
      <td data-label="Check">
        <span className={s.stack}>
          {r.problem ? <Chip status="invalid" /> : <Chip status="matched" />}
          {r.problem && <span className={s.reason}>{PROBLEMS[r.problem]}</span>}
        </span>
      </td>
    </tr>
  )
}
