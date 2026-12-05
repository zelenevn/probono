import { describe, expect, it } from 'vitest'
import { ToolsError } from './errors.ts'
import {
  decideSwap,
  deviationBps,
  formatHbar,
  hbarUnits,
  inputsHash,
  type PolicyRule,
  type Proposal,
  parseTreasuryPolicy,
  policyHash,
  policyRules,
  TINYBAR_PER_HBAR,
  type TreasuryInputs,
  type TreasuryPolicy,
  usdcNeeded,
} from './treasury-policy.ts'

const HBAR = TINYBAR_PER_HBAR
const NOW = 1_796_421_000

const policy: TreasuryPolicy = {
  maxSwap: 25n * HBAR,
  maxDaily: 50n * HBAR,
  maxSlippageBps: 100,
  maxDeviationBps: 500,
  maxQuoteAgeSeconds: 60,
  minReserve: 2n * HBAR,
  verifiedGrantsOnly: true,
}

function inputs(): TreasuryInputs {
  return {
    now: NOW,
    hbarBalance: 10n * HBAR,
    usdcBalance: 5_000n,
    requests: [
      {
        grantId: 'grant-aaaaaaaaaaaaaaaa',
        gap: 200_000n,
        allowed: 100_000n,
        fundBy: NOW + 3_600,
        passed: true,
      },
      {
        grantId: 'grant-bbbbbbbbbbbbbbbb',
        gap: 70_000n,
        allowed: 70_000n,
        fundBy: NOW + 3_600,
        passed: false,
      },
    ],
    quote: { hbarIn: 2n * HBAR, usdcOut: 91_000n, at: NOW - 10 },
    reference: { centEquivalent: 140_486, hbarEquivalent: 30_000 },
    swapped24h: 30n * HBAR,
  }
}

function proposal(): Proposal {
  return { action: 'full', amount: 2n * HBAR, reason: 'Fund the verified protein folding grant.' }
}

type Case = { proposal: Proposal; inputs: TreasuryInputs; policy: TreasuryPolicy }
type Mutation = (current: Case) => Case

const failAlone: Record<PolicyRule, Mutation> = {
  proposal: (current) => ({ ...current, proposal: { ...current.proposal, reason: ' ' } }),
  verified_grants: (current) => ({
    ...current,
    inputs: {
      ...current.inputs,
      requests: current.inputs.requests.map((request) => ({ ...request, passed: false })),
    },
  }),
  quote_age: (current) => ({
    ...current,
    inputs: { ...current.inputs, quote: { ...current.inputs.quote, at: NOW - 61 } },
  }),
  max_swap: (current) => ({ ...current, policy: { ...current.policy, maxSwap: 150_000_000n } }),
  max_daily: (current) => ({
    ...current,
    inputs: { ...current.inputs, swapped24h: 4_850_000_000n },
  }),
  hbar_reserve: (current) => ({
    ...current,
    inputs: { ...current.inputs, hbarBalance: 390_000_000n },
  }),
  max_deviation: (current) => ({
    ...current,
    inputs: { ...current.inputs, quote: { ...current.inputs.quote, usdcOut: 88_000n } },
  }),
}

function base(): Case {
  return { proposal: proposal(), inputs: inputs(), policy }
}

function decide(current: Case) {
  return decideSwap(current.proposal, current.inputs, current.policy)
}

describe('decideSwap', () => {
  it('approves the base case with the minimum output from the quote and the slippage limit', () => {
    expect(decide(base())).toEqual({ verdict: 'approved', minOut: 90_090n })
  })

  it('rounds the minimum output down to the unit', () => {
    const current = base()
    current.inputs.quote.usdcOut = 90_999n
    expect(decide(current)).toEqual({ verdict: 'approved', minOut: 90_089n })
  })

  it.each(policyRules.map((rule) => [rule]))(
    'rejects with %s when only that rule fails',
    (rule) => {
      const verdict = decide(failAlone[rule](base()))
      expect(verdict.verdict).toBe('rejected')
      if (verdict.verdict === 'rejected') expect(verdict.failedRule).toBe(rule)
    },
  )

  it('checks the rules in a fixed order and names only the first that fails', () => {
    expect(policyRules).toEqual([
      'proposal',
      'verified_grants',
      'quote_age',
      'max_swap',
      'max_daily',
      'hbar_reserve',
      'max_deviation',
    ])
    for (const [index, first] of policyRules.entries()) {
      for (const later of policyRules.slice(index + 1)) {
        const verdict = decide(failAlone[later](failAlone[first](base())))
        expect(verdict, `${first} with ${later}`).toMatchObject({
          verdict: 'rejected',
          failedRule: first,
        })
      }
    }
    let everything = base()
    for (const rule of policyRules) everything = failAlone[rule](everything)
    expect(decide(everything)).toMatchObject({ failedRule: 'proposal' })
  })

  it('rejects a quote for another amount than the one proposed', () => {
    const current = base()
    current.proposal.amount = 3n * HBAR
    expect(decide(current)).toMatchObject({ verdict: 'rejected', failedRule: 'proposal' })
  })

  it('rejects a swap of nothing', () => {
    const current = base()
    current.proposal.amount = 0n
    expect(decide(current)).toMatchObject({ verdict: 'rejected', failedRule: 'proposal' })
  })

  it('approves waiting or skipping with an amount of zero and checks nothing else', () => {
    for (const action of ['wait', 'skip'] as const) {
      let current: Case = {
        ...base(),
        proposal: { action, amount: 0n, reason: 'The pool is too thin today.' },
      }
      for (const rule of policyRules.slice(1)) current = failAlone[rule](current)
      expect(decide(current)).toEqual({ verdict: 'approved', minOut: 0n })
    }
  })

  it('rejects waiting with an amount', () => {
    const current: Case = {
      ...base(),
      proposal: { action: 'wait', amount: HBAR, reason: 'Later.' },
    }
    expect(decide(current)).toMatchObject({ verdict: 'rejected', failedRule: 'proposal' })
  })

  it('allows an output up to the need plus the slippage allowance, and not one unit more', () => {
    const current = base()
    current.inputs.usdcBalance = 9_901n
    expect(usdcNeeded(current.inputs)).toBe(90_099n)
    expect(decide(current)).toMatchObject({ verdict: 'approved' })
    current.inputs.usdcBalance = 9_902n
    expect(decide(current)).toMatchObject({ verdict: 'rejected', failedRule: 'verified_grants' })
  })

  it('skips the coverage rule when the policy does not ask for it', () => {
    const current = failAlone.verified_grants(base())
    current.policy = { ...current.policy, verifiedGrantsOnly: false }
    expect(decide(current)).toMatchObject({ verdict: 'approved' })
  })

  it('accepts the limits exactly at their edges', () => {
    const current = base()
    current.inputs.quote.at = NOW - 60
    current.inputs.swapped24h = 48n * HBAR
    current.inputs.hbarBalance = 4n * HBAR
    current.policy = { ...current.policy, maxSwap: 2n * HBAR }
    expect(decide(current)).toMatchObject({ verdict: 'approved' })
  })

  it('measures the deviation against Hedera exchange rate in whole basis points', () => {
    expect(deviationBps(inputs().quote, inputs().reference)).toBe(283n)
    expect(deviationBps({ ...inputs().quote, usdcOut: 88_000n }, inputs().reference)).toBe(604n)
  })
})

describe('the treasury policy file', () => {
  const document = {
    maxSwapHbar: '25',
    maxDailyHbar: '50',
    maxSlippageBps: 100,
    maxDeviationBps: 500,
    maxQuoteAgeSeconds: 60,
    minReserveHbar: '2',
    verifiedGrantsOnly: true,
  }

  it('parses into tinybars and whole basis points', () => {
    expect(parseTreasuryPolicy(document)).toEqual(policy)
  })

  it.each([
    ['an unknown field', { ...document, extra: 1 }],
    ['a missing field', { ...document, maxSwapHbar: undefined }],
    ['a number for an HBAR amount', { ...document, maxSwapHbar: 25 }],
    ['nine decimals', { ...document, minReserveHbar: '0.000000001' }],
    ['a fraction of a basis point', { ...document, maxSlippageBps: 1.5 }],
    ['more than 10000 bps', { ...document, maxDeviationBps: 10_001 }],
    ['a string for the flag', { ...document, verifiedGrantsOnly: 'yes' }],
  ])('refuses %s', (_, value) => {
    const parsed = JSON.parse(JSON.stringify(value))
    expect(() => parseTreasuryPolicy(parsed)).toThrow(ToolsError)
  })

  it('hashes the policy the same way however its file was written', () => {
    const rewritten = parseTreasuryPolicy({
      ...document,
      maxSwapHbar: '25.0',
      minReserveHbar: '2.00000000',
    })
    expect(policyHash(rewritten)).toBe(policyHash(policy))
    expect(policyHash({ ...policy, maxSlippageBps: 101 })).not.toBe(policyHash(policy))
    expect(policyHash(policy)).toMatch(/^[0-9a-f]{64}$/)
  })

  it('hashes the inputs so that any change shows', () => {
    const changed = inputs()
    changed.quote.usdcOut += 1n
    expect(inputsHash(inputs())).toBe(inputsHash(inputs()))
    expect(inputsHash(changed)).not.toBe(inputsHash(inputs()))
  })

  it('formats and parses HBAR amounts both ways', () => {
    expect(hbarUnits('2.5')).toBe(250_000_000n)
    expect(formatHbar(250_000_000n)).toBe('2.5')
    expect(formatHbar(1n)).toBe('0.00000001')
    expect(hbarUnits('2.')).toBeNull()
  })
})
