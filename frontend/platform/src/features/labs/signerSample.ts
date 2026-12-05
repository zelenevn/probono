import type { SampleGrant } from '../grants/fixtures'
import type { SignerGrant } from './signer'

// The policy signer's view of a sample grant (VITE_MOCKS=1 and tests). Figures come from the
// grant samples, so the lab page and the grant page agree.

const STATE: Record<string, SignerGrant['state']> = {
  open: 'open',
  active: 'active',
  closed: 'closed',
  refunded: 'expired',
}

export function sampleSignerGrant(g: SampleGrant): SignerGrant {
  const v = (a: { value: string }) => a.value
  const received = BigInt(v(g.raised))
  const balance = received - BigInt(v(g.spent)) - BigInt(v(g.refunded))
  return {
    grantId: g.id,
    account: g.grantAccount,
    state: STATE[g.status] ?? 'open',
    terms: {
      budget: v(g.budget),
      fundBy: Math.floor(Date.parse(g.fundingDeadline) / 1000),
      spendBy: Math.floor(Date.parse(g.spendingDeadline) / 1000),
      lab: g.lab.ensName,
      title: g.title,
      plan: g.plan.lines.map((l) => ({
        provider: l.provider.ensName,
        model: l.model,
        calls: l.calls,
        unitPrice: v(l.unitPrice),
      })),
    },
    received: v(g.raised),
    accepted: v(g.raised),
    spent: v(g.spent),
    refunded: v(g.refunded),
    balance: (balance > 0n ? balance : 0n).toString(),
    contributions: [],
    payments: g.payments
      .filter((p) => p.status !== 'authorised')
      .map((p) => ({
        transactionId: p.txId,
        consensusTimestamp: `${Math.floor(Date.parse(p.createdAt) / 1000)}.000000000`,
        amount: v(p.amount),
        payer: '0.0.7162784',
        credited: [p.provider.account],
      })),
    refunds: [],
  }
}
