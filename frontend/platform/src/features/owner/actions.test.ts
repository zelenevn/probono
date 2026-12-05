import { describe, expect, it } from 'vitest'
import { describeIntent } from '../../shared/wallet/intents'
import type { AgentAccount } from './account'
import { revokeIntent, withdrawPlan } from './actions'

const USDC = { tokenId: '0.0.429274', decimals: 6 }
const agent = (hbar: bigint, usdc: bigint | null): AgentAccount => ({
  accountId: '0.0.5001',
  deleted: false,
  key: null,
  hbar,
  usdc,
  checkedAt: 0,
})
const owner = { accountId: '0.0.4823001', usdcAssociated: true }

describe('withdrawPlan', () => {
  it('moves all USDC and all HBAR from the agent account to the owner in one transfer', () => {
    const plan = withdrawPlan(agent(1_250_000_000n, 3_500_000n), owner, USDC)
    if (!plan.ok) throw new Error(plan.reason)
    expect(plan.intent).toEqual({
      kind: 'transfer',
      from: '0.0.5001',
      to: '0.0.4823001',
      tinybars: '1250000000',
      token: { tokenId: USDC.tokenId, amount: '3500000', symbol: 'USDC', decimals: 6 },
      memo: 'probono:owner-withdraw',
    })
    // The confirmation shows both amounts before the wallet opens.
    const rows = Object.fromEntries(describeIntent(plan.intent).rows)
    expect(rows).toMatchObject({ Amount: '3.5 USDC', HBAR: '12.5 HBAR', From: '0.0.5001' })
  })

  it('leaves USDC behind when the owner is not associated, and says so', () => {
    const plan = withdrawPlan(agent(100n, 5n), { ...owner, usdcAssociated: false }, USDC)
    expect(plan).toMatchObject({ ok: true, usdc: 0n, tinybars: 100n })
    if (plan.ok) {
      expect(plan.intent.token).toBeUndefined()
      expect(plan.note).toMatch(/not associated/)
    }
  })

  it('refuses an empty account', () => {
    expect(withdrawPlan(agent(0n, null), owner, USDC)).toMatchObject({ ok: false })
    expect(withdrawPlan(agent(0n, 0n), owner, USDC)).toMatchObject({ ok: false })
  })
})

describe('revokeIntent', () => {
  it("sets the agent account's key to the owner's public key", () => {
    expect(revokeIntent('0.0.5001', { type: 'ED25519', hex: 'ab'.repeat(32) })).toMatchObject({
      kind: 'keyUpdate',
      accountId: '0.0.5001',
      publicKey: 'ab'.repeat(32),
    })
  })
})
