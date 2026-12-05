import { describe, expect, it } from 'vitest'
import type { SignerGrant } from '../../integrations/signer'
import type { GrantSummary } from '../grants/api'
import { sampleGrantDetail } from '../grants/fixtures'
import { sampleSignerGrant } from './signerSample'
import { attributePayment, deriveLabUsage, type SignerRead } from './usage'

const LAB = 'kid.labs.probono.eth'
const A = 'a.providers.probono.eth'
const B = 'b.providers.probono.eth'
const usdc = (value: bigint) => ({ value, decimals: 6, symbol: 'USDC' })

const summary = (id: string, over: Partial<GrantSummary> = {}): GrantSummary => ({
  id,
  title: `Grant ${id}`,
  summary: '',
  field: null,
  lab: { ensName: LAB, account: '0.0.7001' },
  status: 'active',
  grantAccount: '0.0.8001',
  budget: usdc(100n),
  raised: usdc(100n),
  spent: usdc(30n),
  refunded: usdc(0n),
  donors: 1,
  matchedPayments: 0,
  fundingDeadline: '2026-12-05T10:00:00Z',
  spendingDeadline: '2026-12-06T10:00:00Z',
  closedAt: null,
  report: null,
  ...over,
})

const plan = [
  { provider: A, model: 'm1', calls: 5, unitPrice: '10' },
  { provider: B, model: 'm2', calls: 2, unitPrice: '25' },
]

const signerGrant = (id: string, over: Partial<SignerGrant> = {}): SignerGrant => ({
  grantId: id,
  account: '0.0.8001',
  state: 'active',
  terms: { budget: '100', fundBy: 1, spendBy: 2, lab: LAB, title: `Signed ${id}`, plan },
  received: '110',
  accepted: '100',
  spent: '70',
  refunded: '10',
  balance: '30',
  contributions: [],
  payments: [
    {
      transactionId: 't1',
      consensusTimestamp: '1.0',
      amount: '20',
      payer: 'f',
      credited: ['0.0.1'],
    },
    {
      transactionId: 't2',
      consensusTimestamp: '2.0',
      amount: '50',
      payer: 'f',
      credited: ['0.0.2'],
    },
  ],
  refunds: [],
  returns: [],
  ...over,
})

describe('attributePayment', () => {
  const accounts = new Map([
    [A, '0.0.1'],
    [B, '0.0.2'],
  ])
  it("uses the provider's account first", () => {
    expect(attributePayment({ amount: 50n, credited: ['0.0.1'] }, plan, accounts)?.provider).toBe(A)
  })
  it('falls back to the only unit price that divides the amount', () => {
    expect(attributePayment({ amount: 75n, credited: ['0.0.9'] }, plan, new Map())?.model).toBe(
      'm2',
    )
    expect(attributePayment({ amount: 50n, credited: ['0.0.9'] }, plan, new Map())).toBeNull()
    expect(attributePayment({ amount: 7n, credited: [] }, plan, new Map())).toBeNull()
  })
})

describe('deriveLabUsage', () => {
  const accounts = new Map([
    [A, '0.0.1'],
    [B, '0.0.2'],
  ])

  it("takes the signer's figures and counts calls per provider and model", () => {
    const signer = new Map<string, SignerRead>([['g1', { kind: 'ok', grant: signerGrant('g1') }]])
    const u = deriveLabUsage({
      lab: LAB,
      grants: [summary('g1')],
      signer,
      providerAccounts: accounts,
    })
    expect(u.rows[0]).toMatchObject({
      source: 'signer',
      title: 'Signed g1',
      raised: 100n,
      spent: 70n,
      returned: 10n,
      balance: 30n,
    })
    expect(u.totals).toEqual({ budget: 100n, raised: 100n, spent: 70n, returned: 10n })
    expect(u.calls).toEqual([
      { provider: B, model: 'm2', calls: 2, payments: 1, spent: 50n },
      { provider: A, model: 'm1', calls: 2, payments: 1, spent: 20n },
    ])
    expect(u.callsMissing).toEqual([])
  })

  it("falls back to the feed's figures and says what is missing", () => {
    const signer = new Map<string, SignerRead>([
      ['g1', { kind: 'unknown' }],
      ['g2', { kind: 'error', message: 'down' }],
    ])
    const grants = [
      summary('g1', { status: 'expired', spent: usdc(0n) }),
      summary('g2'),
      summary('other', { lab: { ensName: 'x.labs.probono.eth', account: '0.0.9' } }),
    ]
    const u = deriveLabUsage({ lab: LAB, grants, signer, providerAccounts: new Map() })
    expect(u.rows.map((r) => [r.id, r.state, r.source, r.balance])).toEqual([
      ['g1', 'expired', 'feed', null],
      ['g2', 'active', 'feed', null],
    ])
    expect(u.calls).toEqual([])
    expect(u.callsMissing).toEqual(['g2'])
    expect(u.account).toBe('0.0.7001')
  })

  it('works without a signer at all and for a lab with no grants', () => {
    expect(
      deriveLabUsage({
        lab: LAB,
        grants: [summary('g1')],
        signer: null,
        providerAccounts: new Map(),
      }).rows[0]?.source,
    ).toBe('feed')
    const empty = deriveLabUsage({
      lab: 'none.labs.probono.eth',
      grants: [summary('g1')],
      signer: null,
      providerAccounts: new Map(),
    })
    expect(empty).toMatchObject({ rows: [], calls: [], account: null })
  })

  it('reads the sample signer view of grant 0142 by unit price alone', () => {
    const g = sampleGrantDetail('0142')
    if (!g) throw new Error('sample grant 0142 exists')
    const view = sampleSignerGrant(g)
    const u = deriveLabUsage({
      lab: g.lab.ensName,
      grants: [summary('0142', { lab: g.lab })],
      signer: new Map([['0142', { kind: 'ok', grant: view }]]),
      providerAccounts: new Map(),
    })
    const counted = u.calls.reduce((t, c) => t + c.spent, 0n) + u.unattributed.spent
    expect(counted).toBe(view.payments.reduce((t, p) => t + BigInt(p.amount), 0n))
    expect(u.calls.length).toBeGreaterThan(0)
  })
})
