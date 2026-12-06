import type { Amount } from '../../shared/amount'
import { toMirrorTxId } from '../../shared/txid'
import type { GrantDetail, GrantSummary } from '../grants/api'

// "My contributions" for the connected wallet, from what the grant list already derives from the
// Mirror Node (grants/derive.ts): no other source. A contribution is a USDC transfer to a grant
// account whose sender is the wallet account. A refund is a USDC transfer from the grant account
// back to the wallet; the policy signer's returns carry the memo
// `probono:return:<excess|expired|unspent>:<grantId>` and are paid by its operator.

export type ReturnKind = 'excess' | 'expired' | 'unspent'

export type MyGrantRow = {
  grantId: string
  title: string
  status: GrantSummary['status']
  sample: boolean
  gave: Amount
  /** The part above the budget or after funding closed, due back. */
  excess: Amount | null
  txIds: string[]
  refunds: MyRefund[]
  /** The grant published its result (report). */
  hasResult: boolean
}

export type MyRefund = {
  txId: string
  amount: Amount
  at: string
  /** From the memo; null when the transfer is not one of the signer's returns. */
  kind: ReturnKind | null
  memo: string | null
  /** The account that paid the transaction fee (the signer's operator for a return). */
  paidBy: string | null
}

const RETURN_MEMO = /^probono:return:(excess|expired|unspent):([a-z0-9-]{1,64})$/i

/** The return kind a memo names for this grant, or null. */
export function returnKind(memo: string | null | undefined, grantId: string): ReturnKind | null {
  const m = memo ? RETURN_MEMO.exec(memo) : null
  return m && m[2] === grantId ? (m[1]?.toLowerCase() as ReturnKind) : null
}

/** `0.0.x-sss-nnn` or `0.0.x@sss.nnn` → `0.0.x`, the fee payer. */
export const payerOf = (txId: string) => /^(\d+\.\d+\.\d+)[-@]/.exec(txId)?.[1] ?? null

/** Live grants carry their ledger rows; sample list entries are summaries only. */
export const hasLedger = (g: GrantSummary): g is GrantDetail =>
  Array.isArray((g as Partial<GrantDetail>).contributions)

export function myContributions(grants: GrantSummary[], account: string): MyGrantRow[] {
  const rows: MyGrantRow[] = []
  for (const g of grants) {
    if (!hasLedger(g)) continue
    const mine = g.contributions.find((c) => c.donor === account)
    const refunds = g.refunds
      ? g.refunds
          .filter((r) => r.to === account)
          .map((r) => ({
            txId: toMirrorTxId(r.txId),
            amount: r.amount,
            at: r.at,
            kind: returnKind(r.memo, g.id),
            memo: r.memo ?? null,
            paidBy: payerOf(r.txId),
          }))
      : indexerRefund(g, mine)
    if (!mine && refunds.length === 0) continue
    rows.push({
      grantId: g.id,
      title: g.title,
      status: g.status,
      sample: g.sample ?? false,
      gave: mine?.amount ?? { ...g.budget, value: 0n },
      excess: mine?.excess ?? null,
      txIds: (mine?.txIds ?? []).map(toMirrorTxId),
      refunds,
      hasResult: g.report !== null,
    })
  }
  return rows
}

/**
 * Indexer-format grants (the samples) carry no refund transfers, only each contribution's share
 * of the grant's one sent refund.
 */
function indexerRefund(g: GrantDetail, mine: GrantDetail['contributions'][number] | undefined) {
  const sent = g.refund?.state === 'sent' ? g.refund : null
  if (!mine?.refund || mine.refund.value === 0n || !sent?.txId || !sent.sentAt) return []
  return [
    {
      txId: toMirrorTxId(sent.txId),
      amount: mine.refund,
      at: sent.sentAt,
      kind: (g.status === 'expired' ? 'expired' : 'unspent') as ReturnKind,
      memo: null,
      paidBy: payerOf(sent.txId),
    },
  ]
}

export function totals(rows: MyGrantRow[], like: Amount) {
  const sum = (values: bigint[]) => ({ ...like, value: values.reduce((a, b) => a + b, 0n) })
  return {
    gave: sum(rows.map((r) => r.gave.value)),
    returned: sum(rows.flatMap((r) => r.refunds.map((x) => x.amount.value))),
  }
}
