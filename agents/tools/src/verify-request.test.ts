import { KeyList, PrivateKey } from '@hiero-ledger/sdk'
import type { GrantRequest } from '@probono/shared'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  GRANT_ACCOUNT,
  grantKeyList,
  LAB_ACCOUNT,
  mirrorKeyOf,
} from '../test/support/grant-payments.ts'
import { sampleQuote } from '../test/support/quotes.ts'
import { json, notFound } from '../test/support/world.ts'
import type { Donation } from './donations.ts'
import { ToolsError } from './errors.ts'
import type { NameResolver, ResolvedName } from './names.ts'
import { type VerifyDeps, verifyRequest } from './verify-request.ts'

const policy = PrivateKey.generateED25519().publicKey
const otherPolicy = PrivateKey.generateED25519().publicKey
const lab = PrivateKey.generateED25519().publicKey
const refund = PrivateKey.generateED25519().publicKey
const LAB = 'lab-a.probono.eth'
const NODE_1 = 'node-1.probono.eth'
const NODE_2 = 'node-2.probono.eth'

let names: Record<string, ResolvedName | 'fail'>
let prices: Record<string, bigint>
let accountKey: unknown

beforeEach(() => {
  names = {
    [LAB]: { account: LAB_ACCOUNT, status: 'active' },
    [NODE_1]: { account: '0.0.11718303', status: 'active', endpoint: 'http://node-1.test/' },
    [NODE_2]: { account: '0.0.11718304', status: 'active', endpoint: 'http://node-2.test/' },
  }
  prices = { 'http://node-1.test/': 2_500n, 'http://node-2.test/': 10_000n }
  accountKey = mirrorKeyOf(grantKeyList({ policy, lab, refund }))
})

const resolve: NameResolver = async (name) => {
  const entry = names[name]
  if (entry === 'fail') throw new ToolsError('resolver_failed', 'directory unreadable')
  return entry ?? null
}

function payeeAt(url: string): string {
  for (const entry of Object.values(names)) {
    if (entry !== 'fail' && entry.endpoint === url) return entry.account
  }
  return '0.0.1'
}

function request(overrides: Partial<GrantRequest> = {}): GrantRequest {
  return {
    v: 1,
    type: 'grant.request',
    grantId: 'grant-0011223344556677',
    lab: LAB,
    title: 'Protein folding baseline runs',
    specUri: 'https://example.org/specs/p.md',
    specHash: 'a1'.repeat(32),
    plan: [
      { provider: NODE_1, model: 'llama', calls: 40, unitPrice: '2500' },
      { provider: NODE_2, model: 'qwen', calls: 10, unitPrice: '10000' },
    ],
    budget: '200000',
    fundBy: 1_796_400_000,
    spendBy: 1_797_000_000,
    account: GRANT_ACCOUNT,
    ...overrides,
  }
}

function deps(overrides: Partial<VerifyDeps> = {}): VerifyDeps {
  return {
    resolve,
    quote: async (endpoint) =>
      sampleQuote({ amount: prices[String(endpoint)] ?? 0n, payTo: payeeAt(String(endpoint)) }),
    fetch: (async () =>
      accountKey === 404 ? notFound() : json({ key: accountKey })) as typeof fetch,
    policyKeyHex: policy.toStringRaw(),
    mandate: { maxPerGrant: 50_000n, maxSharePercent: 50, totalBudget: 120_000n },
    donations: [],
    now: () => 1_796_000_000_000,
    ...overrides,
  }
}

function donation(grantId: string, amount: bigint): Donation {
  return {
    grantId,
    account: '0.0.5005',
    transactionId: '0.0.9-1-000000001',
    amount,
    lapsesAt: 1,
    status: 'confirmed',
    at: '2026-12-04T00:00:00.000Z',
  }
}

async function verify(
  overrides: Partial<GrantRequest> = {},
  payer = LAB_ACCOUNT,
  extra: Partial<VerifyDeps> = {},
) {
  return verifyRequest({ sequenceNumber: 12, payer, request: request(overrides) }, deps(extra))
}

describe('verifyRequest', () => {
  it('passes all five checks for an honest request and says what the mandate allows', async () => {
    const verification = await verify()
    expect(verification.passed).toBe(true)
    expect(Object.values(verification.checks).every((check) => check.ok)).toBe(true)
    expect(verification).toMatchObject({
      grantId: 'grant-0011223344556677',
      sequenceNumber: 12,
      payer: LAB_ACCOUNT,
      checkedAt: 1_796_000_000_000,
      allowed: 50_000n,
    })
  })

  describe('labName', () => {
    it('fails when the lab name does not resolve', async () => {
      delete names[LAB]
      const { checks, passed } = await verify()
      expect(passed).toBe(false)
      expect(checks.labName).toEqual({
        ok: false,
        reason: `${LAB} does not resolve under labs.probono.eth`,
      })
    })

    it('fails when another account paid for the message', async () => {
      const { checks } = await verify({}, '0.0.9999')
      expect(checks.labName.ok).toBe(false)
      expect(checks.labName.reason).toContain('0.0.9999')
    })

    it('raises a resolver failure instead of failing the check', async () => {
      names[LAB] = 'fail'
      await expect(verify()).rejects.toMatchObject({ reason: 'resolver_failed' })
    })
  })

  describe('accountKey', () => {
    it('fails for another key structure', async () => {
      accountKey = mirrorKeyOf(new KeyList([policy, lab, refund], 2))
      const { checks } = await verify()
      expect(checks.accountKey.ok).toBe(false)
      expect(checks.accountKey.reason).toContain('wrong_structure')
    })

    it('fails for another policy key', async () => {
      accountKey = mirrorKeyOf(grantKeyList({ policy: otherPolicy, lab, refund }))
      const { checks } = await verify()
      expect(checks.accountKey.reason).toContain('policy_key_mismatch')
    })

    it('fails when the Mirror Node answers that the account does not exist', async () => {
      accountKey = 404
      const { checks } = await verify()
      expect(checks.accountKey.ok).toBe(false)
      expect(checks.accountKey.reason).toContain('does not show')
    })

    it('raises a Mirror Node failure instead of failing the check', async () => {
      const unavailable = (async () => json({ _status: 'down' }, 503)) as typeof globalThis.fetch
      await expect(verify({}, LAB_ACCOUNT, { fetch: unavailable })).rejects.toMatchObject({
        reason: 'mirror_error',
      })
    })
  })

  describe('providers', () => {
    it('fails when a provider does not resolve', async () => {
      delete names[NODE_2]
      const { checks } = await verify()
      expect(checks.providers).toEqual({
        ok: false,
        reason: `${NODE_2} does not resolve under providers.probono.eth`,
      })
    })

    it('fails when a provider is not active', async () => {
      names[NODE_2] = {
        account: '0.0.11718304',
        status: 'delisted',
        endpoint: 'http://node-2.test/',
      }
      const { checks } = await verify()
      expect(checks.providers).toEqual({ ok: false, reason: `${NODE_2} has status delisted` })
    })
  })

  describe('budget', () => {
    it('fails when the budget is not the sum of the plan lines', async () => {
      const { checks } = await verify({ budget: '200001' })
      expect(checks.budget).toEqual({
        ok: false,
        reason: 'budget 200001 is not the sum of the plan lines, 200000',
      })
    })

    it('fails when a unit price differs from the live quote', async () => {
      prices['http://node-2.test/'] = 12_000n
      const { checks } = await verify()
      expect(checks.budget).toEqual({
        ok: false,
        reason: `${NODE_2} qwen: unit price 10000, live quote 12000`,
      })
    })
  })

  describe('mandate', () => {
    it('fails when the total budget is used up', async () => {
      const { checks, allowed } = await verify({}, LAB_ACCOUNT, {
        donations: [donation('grant-other', 120_000n)],
      })
      expect(allowed).toBe(0n)
      expect(checks.mandate).toEqual({
        ok: false,
        reason: 'the mandate allows nothing more for this grant: totalBudget is used up',
      })
    })

    it('fails when this grant already had the most the donor gives one grant', async () => {
      const { checks } = await verify({}, LAB_ACCOUNT, {
        donations: [donation('grant-0011223344556677', 50_000n)],
      })
      expect(checks.mandate.ok).toBe(false)
      expect(checks.mandate.reason).toContain('maxPerGrant')
    })

    it('fails when the share of a tiny budget rounds to nothing', async () => {
      const plan = [{ provider: NODE_1, model: 'llama', calls: 1, unitPrice: '1' }]
      prices['http://node-1.test/'] = 1n
      const { checks } = await verify({ plan, budget: '1' })
      expect(checks.mandate.ok).toBe(false)
      expect(checks.mandate.reason).toContain('maxSharePercent')
    })
  })
})
