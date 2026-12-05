import type { GrantSummary } from '../grants/api'
import type { SignerGrant, SignerState } from './signer'

/**
 * A lab's usage, as pure functions: its grants from the grant list (read from the request feed and
 * the ledger), each with the policy signer's view when the signer answers. usageSource.ts reads;
 * this file adds up and attributes payments to the plan's providers and models.
 */

export type GrantState = SignerState | 'open' | 'active' | 'closed' | 'expired'

/** What the signer said about one grant. */
export type SignerRead =
  | { kind: 'ok'; grant: SignerGrant }
  /** The signer did not open this grant (404). */
  | { kind: 'unknown' }
  | { kind: 'error'; message: string }

export type UsageRow = {
  id: string
  title: string
  sample: boolean
  state: GrantState
  /** Where the amounts come from. */
  source: 'signer' | 'feed'
  budget: bigint
  raised: bigint
  spent: bigint
  returned: bigint
  /** USDC on the grant account now; known from the signer only. */
  balance: bigint | null
  payments: number | null
  fundingDeadline: string
  spendingDeadline: string
}

export type CallsRow = {
  provider: string
  model: string
  /** Null when a payment is not a whole number of calls at the plan's unit price. */
  calls: number | null
  payments: number
  spent: bigint
}

export type LabUsage = {
  lab: string
  /** The lab's agent account, from its grants. */
  account: string | null
  rows: UsageRow[]
  totals: { budget: bigint; raised: bigint; spent: bigint; returned: bigint }
  calls: CallsRow[]
  /** Payments the plan could not attribute to one provider and model. */
  unattributed: { payments: number; spent: bigint }
  /** Grants whose calls could not be counted because the signer had no answer for them. */
  callsMissing: string[]
}

/** The grant list's status in the signer's words: a grant that missed its budget is `expired`. */
const feedState = (status: GrantSummary['status']): GrantState =>
  status === 'refunded' ? 'expired' : status

type PlanLine = NonNullable<SignerGrant['terms']>['plan'][number]

/**
 * The plan line a provider payment pays for: by the provider's account when ENS gave it,
 * otherwise by the only unit price the amount is a whole multiple of. Null when ambiguous.
 */
export function attributePayment(
  payment: { amount: bigint; credited: string[] },
  plan: PlanLine[],
  providerAccounts: ReadonlyMap<string, string | null>,
): PlanLine | null {
  const divides = (l: PlanLine) => {
    const unit = BigInt(l.unitPrice)
    return unit > 0n && payment.amount % unit === 0n
  }
  const byAccount = plan.filter((l) => {
    const account = providerAccounts.get(l.provider)
    return account != null && payment.credited.includes(account)
  })
  const pool = byAccount.length > 0 ? byAccount : plan
  if (pool.length === 1 && byAccount.length === 1) return pool[0] ?? null
  const fits = pool.filter(divides)
  const distinct = new Set(fits.map((l) => `${l.provider}\n${l.model}`))
  return distinct.size === 1 ? (fits[0] ?? null) : null
}

export function deriveLabUsage({
  lab,
  grants,
  signer,
  providerAccounts,
}: {
  lab: string
  /** The grant list; only this lab's grants are used. */
  grants: GrantSummary[]
  /** Null when the signer is not configured or /config could not be read. */
  signer: ReadonlyMap<string, SignerRead> | null
  providerAccounts: ReadonlyMap<string, string | null>
}): LabUsage {
  const mine = grants.filter((g) => g.lab.ensName === lab)
  const rows: UsageRow[] = []
  const calls = new Map<string, CallsRow>()
  const unattributed = { payments: 0, spent: 0n }
  const callsMissing: string[] = []

  for (const g of mine) {
    const read = signer?.get(g.id)
    const s = read?.kind === 'ok' ? read.grant : null
    if (s) {
      rows.push({
        id: g.id,
        title: s.terms?.title ?? g.title,
        sample: g.sample === true,
        state: s.state,
        source: 'signer',
        budget: BigInt(s.terms?.budget ?? g.budget.value),
        raised: BigInt(s.accepted),
        spent: BigInt(s.spent),
        returned: BigInt(s.refunded),
        balance: BigInt(s.balance),
        payments: s.payments.length,
        fundingDeadline: g.fundingDeadline,
        spendingDeadline: g.spendingDeadline,
      })
      const plan = s.terms?.plan ?? []
      for (const p of s.payments) {
        const amount = BigInt(p.amount)
        const line = attributePayment({ amount, credited: p.credited }, plan, providerAccounts)
        if (!line) {
          unattributed.payments++
          unattributed.spent += amount
          continue
        }
        const key = `${line.provider}\n${line.model}`
        const row = calls.get(key) ?? {
          provider: line.provider,
          model: line.model,
          calls: 0,
          payments: 0,
          spent: 0n,
        }
        const unit = BigInt(line.unitPrice)
        const n = unit > 0n && amount % unit === 0n ? Number(amount / unit) : null
        row.calls = row.calls === null || n === null ? null : row.calls + n
        row.payments++
        row.spent += amount
        calls.set(key, row)
      }
    } else {
      rows.push({
        id: g.id,
        title: g.title,
        sample: g.sample === true,
        state: feedState(g.status),
        source: 'feed',
        budget: g.budget.value,
        raised: g.raised.value,
        spent: g.spent.value,
        returned: g.refunded.value,
        balance: null,
        payments: null,
        fundingDeadline: g.fundingDeadline,
        spendingDeadline: g.spendingDeadline,
      })
      if (g.spent.value > 0n) callsMissing.push(g.id)
    }
  }

  const sum = (pick: (r: UsageRow) => bigint) => rows.reduce((t, r) => t + pick(r), 0n)
  return {
    lab,
    account: mine.find((g) => !g.sample)?.lab.account ?? mine[0]?.lab.account ?? null,
    rows,
    totals: {
      budget: sum((r) => r.budget),
      raised: sum((r) => r.raised),
      spent: sum((r) => r.spent),
      returned: sum((r) => r.returned),
    },
    calls: [...calls.values()].sort((a, b) =>
      a.spent === b.spent ? a.provider.localeCompare(b.provider) : a.spent > b.spent ? -1 : 1,
    ),
    unattributed,
    callsMissing,
  }
}
