/**
 * Which grant a payment came from. Every payment to a provider goes out of a grant account, so
 * the payer is that account. The indexer also names the grant (`grantId`); the Mirror Node
 * fallback does not, and then the payer is looked up among the grant accounts of the grant list.
 */

/** The grant list's fields this page needs. */
export type GrantEntry = { id: string; title: string; grantAccount: string; sample?: boolean }

export type GrantIndex = {
  byId: ReadonlyMap<string, GrantEntry>
  byAccount: ReadonlyMap<string, GrantEntry>
}

export const emptyGrantIndex: GrantIndex = { byId: new Map(), byAccount: new Map() }

/** Live grants win over samples that share an id or an account. */
export function grantIndex(grants: readonly GrantEntry[]): GrantIndex {
  const byId = new Map<string, GrantEntry>()
  const byAccount = new Map<string, GrantEntry>()
  const ordered = [...grants].sort((a, b) => Number(Boolean(a.sample)) - Number(Boolean(b.sample)))
  for (const g of ordered) {
    if (!byId.has(g.id)) byId.set(g.id, g)
    if (!byAccount.has(g.grantAccount)) byAccount.set(g.grantAccount, g)
  }
  return { byId, byAccount }
}

export type PaymentGrant = {
  /** The value of the page's `grant` filter: the grant id, or the payer account when unknown. */
  key: string
  /** null when neither the indexer nor the grant list names the grant. */
  id: string | null
  /** null when the grant list does not have the grant (not read yet, or failed). */
  title: string | null
  /** The paying grant account. */
  account: string | null
}

export function grantOf(
  payment: { payer: string | null; grantId?: string | null },
  index: GrantIndex,
): PaymentGrant | null {
  const named = payment.grantId ? index.byId.get(payment.grantId) : undefined
  const found = named ?? (payment.payer ? index.byAccount.get(payment.payer) : undefined)
  const id = payment.grantId || found?.id || null
  const account = payment.payer ?? found?.grantAccount ?? null
  const key = id ?? account
  if (!key) return null
  return { key, id, title: found && found.id === id ? found.title : null, account }
}

/** A `grant` filter value matches by grant id or by grant account. */
export const matchesGrant = (grant: PaymentGrant | null, value: string) =>
  grant !== null && (grant.key === value || grant.id === value || grant.account === value)
