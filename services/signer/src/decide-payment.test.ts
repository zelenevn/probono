import type { GrantRequest, Message, TopicMessage } from '@probono/shared'
import { describe, expect, it } from 'vitest'
import { type DecisionContext, decidePayment, paymentRefusals } from './decide-payment.ts'
import { deriveGrantState, type GrantLedger, type UsdcTransfer } from './grant-state.ts'
import type { PaymentRequest } from './payment-request.ts'
import {
  ProviderResolverError,
  type ResolvedProvider,
  type ResolveProvider,
} from './provider-resolver.ts'
import type { Reservation } from './reservations.ts'

const GRANT = '0.0.500'
const LAB = '0.0.600'
const OPERATOR = '0.0.700'
const DONOR = '0.0.801'
const STRANGER = '0.0.999'
const FEE_PAYER = '0.0.7162784'
const USDC = '0.0.429274'
const PAYEE = '0.0.11718303'
const GRANT_ID = 'grant-decide-01'
const SPEND_BY = 2_000
const NOW = 500

const terms: GrantRequest = {
  v: 1,
  type: 'grant.request',
  grantId: GRANT_ID,
  lab: 'lab-a.probono.eth',
  title: 'Decision test',
  specUri: 'https://example.org/spec.md',
  specHash: 'a'.repeat(64),
  plan: [
    { provider: 'node-1.probono.eth', model: 'small', calls: 2, unitPrice: '10000' },
    { provider: 'node-1.probono.eth', model: 'large', calls: 1, unitPrice: '30000' },
  ],
  budget: '50000',
  fundBy: 1_000,
  spendBy: SPEND_BY,
  account: GRANT,
}

function posted(message: Message, payer: string, seconds: number): TopicMessage {
  return { sequenceNumber: seconds, consensusTimestamp: `${seconds}.000000000`, payer, message }
}

function transfer(payer: string, from: string, to: string, amount: bigint, at: number) {
  return {
    transactionId: `${payer}-${at}-000000000`,
    consensusTimestamp: `${at}.000000001`,
    movements: [
      { account: from, amount: -amount },
      { account: to, amount },
    ],
  } satisfies UsdcTransfer
}

const funded = transfer(DONOR, DONOR, GRANT, 50_000n, 200)
const resultPosted = posted(
  {
    v: 1,
    type: 'grant.result',
    grantId: GRANT_ID,
    resultUri: 'https://x.org/r',
    resultHash: 'b'.repeat(64),
  },
  LAB,
  300,
)

function ledger(
  options: { transfers?: UsdcTransfer[]; messages?: TopicMessage[]; now?: number } = {},
): GrantLedger {
  const transfers = options.transfers ?? [funded]
  return deriveGrantState({
    grant: { grantId: GRANT_ID, accountId: GRANT, labAccountId: LAB },
    parties: { operatorAccountId: OPERATOR, facilitatorFeePayer: FEE_PAYER },
    transfers,
    messages: options.messages ?? [posted(terms, LAB, 100)],
    balance: 0n,
    now: options.now ?? NOW,
  })
}

const listed: ResolvedProvider = { account: PAYEE, status: 'active', block: 7_123_456 }

function resolverFor(answer: ResolvedProvider | null): ResolveProvider {
  return async () => answer
}

const request: PaymentRequest = {
  requestId: 'req-0001',
  grantId: GRANT_ID,
  provider: 'node-1.probono.eth',
  model: 'small',
  amount: '10000',
  asset: USDC,
  payTo: PAYEE,
  feePayer: FEE_PAYER,
  requestedAt: NOW,
}

function context(overrides: Partial<DecisionContext> = {}): DecisionContext {
  return {
    ledger: ledger(),
    reservations: [],
    now: NOW,
    usdcTokenId: USDC,
    facilitatorFeePayer: FEE_PAYER,
    resolve: resolverFor(listed),
    perCallCap: null,
    log: () => undefined,
    ...overrides,
  }
}

function reserved(amount: bigint, index: number): Reservation {
  return {
    grantId: GRANT_ID,
    transactionId: `${FEE_PAYER}-${400 + index}-000000000`,
    amount,
    lapsesAt: NOW + 100,
  }
}

describe('decidePayment', () => {
  it('approves a request that passes every check', async () => {
    await expect(decidePayment(request, context())).resolves.toEqual({
      approved: true,
      amount: 10_000n,
      resolved: listed,
    })
  })

  it('approves an amount below the unit price', async () => {
    await expect(decidePayment({ ...request, amount: '1' }, context())).resolves.toMatchObject({
      approved: true,
      amount: 1n,
    })
  })

  it('approves an amount that uses up exactly what is left', async () => {
    const decision = decidePayment(
      { ...request, model: 'large', amount: '30000' },
      context({ reservations: [reserved(20_000n, 1)] }),
    )
    await expect(decision).resolves.toMatchObject({ approved: true })
  })

  type RefusalCase = {
    reason: (typeof paymentRefusals)[number]
    name: string
    request?: Partial<PaymentRequest>
    context?: Partial<DecisionContext>
    resolved: ResolvedProvider | null
  }

  const refusals: RefusalCase[] = [
    {
      reason: 'grant_not_active',
      name: 'a grant that is not funded yet',
      context: { ledger: ledger({ transfers: [transfer(DONOR, DONOR, GRANT, 1_000n, 200)] }) },
      resolved: null,
    },
    {
      reason: 'grant_past_spend_by',
      name: 'a grant whose spendBy has passed',
      context: { ledger: ledger({ now: SPEND_BY + 1 }), now: SPEND_BY + 1 },
      resolved: null,
    },
    {
      reason: 'grant_result_posted',
      name: 'a grant whose lab posted its result',
      context: { ledger: ledger({ messages: [posted(terms, LAB, 100), resultPosted] }) },
      resolved: null,
    },
    {
      reason: 'grant_unexpected_debit',
      name: 'a grant with an unexpected debit',
      context: {
        ledger: ledger({ transfers: [funded, transfer(STRANGER, GRANT, STRANGER, 1n, 300)] }),
      },
      resolved: null,
    },
    {
      reason: 'wrong_asset',
      name: 'an asset other than the configured USDC',
      request: { asset: '0.0.429275' },
      resolved: null,
    },
    {
      reason: 'wrong_fee_payer',
      name: 'a fee payer other than the facilitator',
      request: { feePayer: '0.0.9185802' },
      resolved: null,
    },
    {
      reason: 'not_in_plan',
      name: 'a provider the plan does not name',
      request: { provider: 'node-2.probono.eth' },
      resolved: null,
    },
    {
      reason: 'not_in_plan',
      name: 'a model the plan does not list for the provider',
      request: { model: 'medium' },
      resolved: null,
    },
    {
      reason: 'provider_not_found',
      name: 'a provider name that does not resolve',
      context: { resolve: resolverFor(null) },
      resolved: null,
    },
    {
      reason: 'payee_mismatch',
      name: 'a payTo other than the account the name resolves to',
      request: { payTo: '0.0.11718304' },
      resolved: listed,
    },
    {
      reason: 'provider_delisted',
      name: 'a delisted provider',
      context: { resolve: resolverFor({ ...listed, status: 'delisted' }) },
      resolved: { ...listed, status: 'delisted' },
    },
    {
      reason: 'provider_status_unknown',
      name: 'a provider whose status is neither active nor delisted',
      context: { resolve: resolverFor({ ...listed, status: 'paused' }) },
      resolved: { ...listed, status: 'paused' },
    },
    {
      reason: 'provider_status_unknown',
      name: 'a status that only differs from delisted in case',
      context: { resolve: resolverFor({ ...listed, status: 'Delisted' }) },
      resolved: { ...listed, status: 'Delisted' },
    },
    {
      reason: 'resolver_failed',
      name: 'a resolver that fails',
      context: {
        resolve: async () => {
          throw new ProviderResolverError('Sepolia RPC timed out')
        },
      },
      resolved: null,
    },
    {
      reason: 'amount_not_positive',
      name: 'a zero amount',
      request: { amount: '0' },
      resolved: listed,
    },
    {
      reason: 'amount_above_unit_price',
      name: 'an amount one unit above the unit price',
      request: { amount: '10001' },
      resolved: listed,
    },
    {
      reason: 'amount_above_call_cap',
      name: 'an amount within the unit price but above the per-call cap',
      request: { amount: '10000' },
      context: { perCallCap: 9_999n },
      resolved: listed,
    },
    {
      reason: 'over_budget',
      name: 'an amount that, with what is spent and reserved, exceeds the budget',
      request: { model: 'large', amount: '30000' },
      context: { reservations: [reserved(10_000n, 1), reserved(10_001n, 2)] },
      resolved: listed,
    },
    {
      reason: 'over_budget',
      name: 'an amount above what is left after payments on the ledger',
      request: { model: 'large', amount: '30000' },
      context: {
        ledger: ledger({ transfers: [funded, transfer(FEE_PAYER, GRANT, PAYEE, 20_001n, 300)] }),
      },
      resolved: listed,
    },
  ]

  it.each(refusals)('refuses $name with $reason', async (refusal) => {
    const decision = await decidePayment(
      { ...request, ...refusal.request },
      context(refusal.context),
    )
    expect(decision).toEqual({
      approved: false,
      reason: refusal.reason,
      resolved: refusal.resolved,
    })
  })

  it('has a unit test for every reason code', () => {
    expect(new Set(refusals.map((refusal) => refusal.reason))).toEqual(new Set(paymentRefusals))
  })

  it('approves an amount exactly at the per-call cap', async () => {
    await expect(decidePayment(request, context({ perCallCap: 10_000n }))).resolves.toMatchObject({
      approved: true,
    })
  })

  it('logs the cause of a resolver failure with the grant and provider', async () => {
    const logged: string[] = []
    await decidePayment(
      request,
      context({
        resolve: async () => {
          throw new ProviderResolverError('provider directory /x: not JSON')
        },
        log: (line) => logged.push(line),
      }),
    )
    expect(logged).toHaveLength(1)
    expect(logged[0]).toContain(GRANT_ID)
    expect(logged[0]).toContain('node-1.probono.eth')
    expect(logged[0]).toContain('provider directory /x: not JSON')
  })

  it('does not turn a programming error in the resolver into a refusal', async () => {
    const decision = decidePayment(
      request,
      context({
        resolve: async () => {
          throw new TypeError('cannot read properties of undefined')
        },
      }),
    )
    await expect(decision).rejects.toThrow(TypeError)
  })

  it('stops at the first check that fails', async () => {
    const decision = await decidePayment(
      { ...request, asset: '0.0.1', feePayer: '0.0.2', provider: 'node-9.probono.eth' },
      context({ ledger: ledger({ now: SPEND_BY + 1 }) }),
    )
    expect(decision).toMatchObject({ reason: 'grant_past_spend_by' })
  })

  it('does not ask the resolver when an earlier check fails', async () => {
    let asked = false
    await decidePayment(
      { ...request, model: 'medium' },
      context({
        resolve: async () => {
          asked = true
          return listed
        },
      }),
    )
    expect(asked).toBe(false)
  })
})
