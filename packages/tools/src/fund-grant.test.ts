import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PrivateKey, Transaction, type TransferTransaction } from '@hiero-ledger/sdk'
import { config, type GrantRequest, type Message, toMirrorTxId } from '@probono/shared'
import { beforeEach, describe, expect, it } from 'vitest'
import { json, mirrorTransaction, notFound } from '../test/support/world.ts'
import { readDonations, recordDonation } from './donations.ts'
import { ToolsError } from './errors.ts'
import { type FundDeps, fundGrant } from './fund-grant.ts'
import type { GrantView } from './signer-client.ts'
import type { Verification } from './verify-request.ts'

const donorKey = PrivateKey.generateED25519()
const DONOR_ACCOUNT = '0.0.8008'
const GRANT_ID = 'grant-0011223344556677'
const GRANT_ACCOUNT = '0.0.5005'
const NOW = Date.now()

type LedgerEntry = { transactionId: string; amount: bigint; memo: string; from: string }

let dir: string
let ledger: LedgerEntry[]
let submissions: Uint8Array[]
let submitFaults: ('lost-before' | 'lost-after')[]
let balance: bigint
let view: GrantView
let posted: Message[]

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'probono-fund-'))
  ledger = []
  submissions = []
  submitFaults = []
  balance = 5_000n
  view = {
    grantId: GRANT_ID,
    account: GRANT_ACCOUNT,
    state: 'open',
    accepted: 5_000n,
    spent: 0n,
    terms: { budget: 200_000n, fundBy: 1_896_400_000, spendBy: 1_897_000_000 },
  }
  posted = []
})

const request: GrantRequest = {
  v: 1,
  type: 'grant.request',
  grantId: GRANT_ID,
  lab: 'lab-a.probono.eth',
  title: 'Protein folding baseline runs',
  specUri: 'https://example.org/specs/p.md',
  specHash: 'a1'.repeat(32),
  plan: [{ provider: 'node-1.probono.eth', model: 'llama', calls: 80, unitPrice: '2500' }],
  budget: '200000',
  fundBy: 1_896_400_000,
  spendBy: 1_897_000_000,
  account: GRANT_ACCOUNT,
}

function verification(overrides: Partial<Verification> = {}): Verification {
  const ok = { ok: true, reason: 'fine' }
  return {
    sequenceNumber: 12,
    payer: '0.0.4004',
    request,
    grantId: GRANT_ID,
    checkedAt: NOW,
    checks: { labName: ok, accountKey: ok, providers: ok, budget: ok, mandate: ok },
    passed: true,
    allowed: 50_000n,
    ...overrides,
  }
}

function settle(bytes: Uint8Array): void {
  const transfer = Transaction.fromBytes(bytes) as TransferTransaction
  const transactionId = toMirrorTxId(String(transfer.transactionId))
  if (ledger.some((entry) => entry.transactionId === transactionId)) {
    throw new Error('DUPLICATE_TRANSACTION')
  }
  const credit = transfer.tokenTransfers.get(config.usdc.tokenId)?.get(GRANT_ACCOUNT)
  const amount = BigInt(credit?.toString() ?? '0')
  ledger.push({ transactionId, amount, memo: transfer.transactionMemo, from: DONOR_ACCOUNT })
  balance += amount
}

const mirrorFetch = (async (input: string | URL) => {
  const url = new URL(String(input))
  if (url.pathname === `/api/v1/accounts/${GRANT_ACCOUNT}/tokens`) {
    return json({
      tokens: [{ token_id: config.usdc.tokenId, balance: Number(balance) }],
      links: { next: null },
    })
  }
  const transactionId = url.pathname.split('/').at(-1) ?? ''
  const found = ledger.find((entry) => entry.transactionId === transactionId)
  if (!found) return notFound()
  return json(
    mirrorTransaction(transactionId, 'SUCCESS', {
      account: GRANT_ACCOUNT,
      amount: Number(found.amount),
    }),
  )
}) as typeof fetch

function deps(overrides: Partial<FundDeps> = {}): FundDeps {
  return {
    donor: { accountId: DONOR_ACCOUNT, privateKey: donorKey },
    donorName: 'donor-a.probono.eth',
    grant: async () => view,
    submit: async (bytes) => {
      submissions.push(bytes)
      const fault = submitFaults.shift()
      if (fault === 'lost-before') throw new Error('connection reset before the node answered')
      settle(bytes)
      if (fault === 'lost-after') throw new Error('connection reset after the node accepted')
    },
    post: async (message) => {
      posted.push(message)
      return { txId: '0.0.8008-1796375000-000000009', sequenceNumber: 30 }
    },
    donationsPath: join(dir, 'donations.json'),
    mandate: { maxPerGrant: 50_000n, maxSharePercent: 50, totalBudget: 120_000n },
    fetch: mirrorFetch,
    now: () => NOW,
    sleep: async () => {},
    ...overrides,
  }
}

async function failure(promise: Promise<unknown>): Promise<ToolsError> {
  const error = await promise.catch((caught: unknown) => caught)
  if (error instanceof ToolsError) return error
  throw new Error(`expected a ToolsError, got ${String(error)}`)
}

describe('fundGrant', () => {
  it('sends what the mandate allows within the gap, with the grant ID as memo', async () => {
    const funded = await fundGrant(verification(), deps())
    expect(funded.amount).toBe(50_000n)
    expect(ledger).toEqual([
      { transactionId: funded.transactionId, amount: 50_000n, memo: GRANT_ID, from: DONOR_ACCOUNT },
    ])
    expect(funded.hashscanUrl).toBe(
      `https://hashscan.io/testnet/transaction/${funded.transactionId}`,
    )
  })

  it('posts grant.funding with the five results once the transfer is confirmed', async () => {
    const funded = await fundGrant(verification(), deps())
    expect(posted).toEqual([
      {
        v: 1,
        type: 'grant.funding',
        grantId: GRANT_ID,
        donor: 'donor-a.probono.eth',
        amount: '50000',
        txId: funded.transactionId,
        checks: { labName: true, accountKey: true, providers: true, budget: true, mandate: true },
      },
    ])
    expect(funded.funding.txId).toBe('0.0.8008-1796375000-000000009')
  })

  it('records the gift so the mandate holds across runs', async () => {
    const funded = await fundGrant(verification(), deps())
    expect(await readDonations(join(dir, 'donations.json'))).toEqual([
      expect.objectContaining({
        grantId: GRANT_ID,
        transactionId: funded.transactionId,
        amount: 50_000n,
        status: 'confirmed',
      }),
    ])
  })

  describe('refuses without a full, fresh verification', () => {
    it.each(['labName', 'accountKey', 'providers', 'budget', 'mandate'] as const)(
      'when %s failed',
      async (name) => {
        const failed = verification({ passed: false })
        failed.checks = { ...failed.checks, [name]: { ok: false, reason: 'no' } }
        expect((await failure(fundGrant(failed, deps()))).reason).toBe('verification_required')
        expect(submissions).toEqual([])
      },
    )

    it('when passed is claimed but a check failed', async () => {
      const claimed = verification()
      claimed.checks = { ...claimed.checks, budget: { ok: false, reason: 'no' } }
      expect((await failure(fundGrant(claimed, deps()))).reason).toBe('verification_required')
    })

    it('when the verification is older than five minutes', async () => {
      const stale = verification({ checkedAt: NOW - 5 * 60_000 - 1 })
      expect((await failure(fundGrant(stale, deps()))).reason).toBe('verification_required')
    })
  })

  describe('never sends more than the gap', () => {
    it('caps the default amount at the gap read just before sending', async () => {
      view.accepted = 190_000n
      balance = 190_000n
      expect((await fundGrant(verification(), deps())).amount).toBe(10_000n)
    })

    it('uses the smaller of the signer gap and the ledger gap', async () => {
      balance = 195_000n
      expect((await fundGrant(verification(), deps())).amount).toBe(5_000n)
    })

    it('refuses an explicit amount above the gap', async () => {
      balance = 195_000n
      const error = await failure(fundGrant(verification(), deps(), { amount: 5_001n }))
      expect(error.reason).toBe('over_gap')
      expect(submissions).toEqual([])
    })

    it('refuses a grant that is no longer open', async () => {
      view.state = 'active'
      expect((await failure(fundGrant(verification(), deps()))).reason).toBe('grant_not_open')
    })

    it('refuses a grant whose signer terms differ from the verified request', async () => {
      view.terms = { budget: 1n, fundBy: 1, spendBy: 2 }
      expect((await failure(fundGrant(verification(), deps()))).reason).toBe('grant_not_open')
    })

    it('refuses a grant whose fundBy has passed by this clock', async () => {
      const at = (request.fundBy + 1) * 1_000
      const error = await failure(
        fundGrant(verification({ checkedAt: at }), deps({ now: () => at })),
      )
      expect(error.reason).toBe('grant_not_open')
    })
  })

  describe('refuses to exceed each mandate limit', () => {
    it('maxPerGrant', async () => {
      const error = await failure(fundGrant(verification(), deps(), { amount: 50_001n }))
      expect(error.reason).toBe('mandate_exceeded')
      expect(error.detail).toContain('maxPerGrant')
    })

    it('maxSharePercent', async () => {
      const mandate = { maxPerGrant: 500_000n, maxSharePercent: 10, totalBudget: 900_000n }
      const error = await failure(fundGrant(verification(), deps({ mandate }), { amount: 20_001n }))
      expect(error.reason).toBe('mandate_exceeded')
      expect(error.detail).toContain('maxSharePercent')
    })

    it('totalBudget, counting gifts recorded by earlier runs', async () => {
      await recordDonation(join(dir, 'donations.json'), {
        grantId: 'grant-other',
        transactionId: '0.0.8008-1-000000001',
        amount: 100_000n,
      })
      const error = await failure(fundGrant(verification(), deps(), { amount: 20_001n }))
      expect(error.reason).toBe('mandate_exceeded')
      expect(error.detail).toContain('totalBudget')
      expect((await fundGrant(verification(), deps())).amount).toBe(20_000n)
    })
  })

  describe('a retry after a network failure moves the money once', () => {
    it('when the first submission never reached the network', async () => {
      submitFaults = ['lost-before']
      const funded = await fundGrant(verification(), deps())
      expect(submissions).toHaveLength(2)
      expect(Buffer.from(submissions[1] ?? []).equals(Buffer.from(submissions[0] ?? []))).toBe(true)
      expect(ledger.map((entry) => entry.transactionId)).toEqual([funded.transactionId])
    })

    it('when the first submission landed but its answer was lost', async () => {
      submitFaults = ['lost-after']
      const funded = await fundGrant(verification(), deps())
      expect(submissions).toHaveLength(2)
      expect(ledger).toHaveLength(1)
      expect(ledger[0]?.transactionId).toBe(funded.transactionId)
      expect(balance).toBe(55_000n)
    })
  })

  it('marks the gift failed and posts nothing when the transfer never reaches consensus', async () => {
    const run = fundGrant(
      verification(),
      deps({
        submit: async (bytes) => {
          submissions.push(bytes)
          throw new Error('connection refused')
        },
      }),
    )
    const error = await failure(run)
    expect(error.reason).toBe('funding_failed')
    expect(error.transactionId).toMatch(/^0\.0\.8008-/)
    expect(posted).toEqual([])
    expect((await readDonations(join(dir, 'donations.json')))[0]?.status).toBe('failed')
  })

  it('reports a failed post after the money moved with the transfer ID', async () => {
    const error = await failure(
      fundGrant(
        verification(),
        deps({
          post: async () => {
            throw new Error('INSUFFICIENT_PAYER_BALANCE')
          },
        }),
      ),
    )
    expect(error.reason).toBe('post_failed')
    expect(error.transactionId).toBe(ledger[0]?.transactionId)
  })
})
