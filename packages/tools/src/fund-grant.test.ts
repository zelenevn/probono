import { chmod, mkdtemp, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PrivateKey, Transaction, type TransferTransaction } from '@hiero-ledger/sdk'
import {
  config,
  type GrantRequest,
  type Message,
  type TopicRead,
  toMirrorTxId,
} from '@probono/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  GRANT_ACCOUNT,
  GRANT_ID,
  grantAccountAnswer,
  LAB_ACCOUNT,
} from '../test/support/grant-payments.ts'
import { sampleQuote } from '../test/support/quotes.ts'
import { failure, json, mirrorTransaction, notFound } from '../test/support/world.ts'
import { type Donation, readDonations, recordDonation } from './donations.ts'
import { ToolsError } from './errors.ts'
import { type FundDeps, fundGrant, PENDING_GRACE_MS } from './fund-grant.ts'
import type { ResolvedName } from './names.ts'
import type { GrantView } from './signer-client.ts'

const policy = PrivateKey.generateED25519().publicKey
const lab = PrivateKey.generateED25519().publicKey
const refund = PrivateKey.generateED25519().publicKey
const donorKey = PrivateKey.generateED25519()
const DONOR_ACCOUNT = '0.0.8008'
const LAB = 'lab-a.probono.eth'
const OTHER_GRANT = 'grant-ffffffffffffffff'
const OTHER_ACCOUNT = '0.0.6006'
const NODE_1 = 'node-1.probono.eth'
const ENDPOINT = 'http://node-1.test/'

type LedgerEntry = { transactionId: string; amount: bigint; memo: string; to: string }

let dir: string
let clock: { t: number }
let ledger: LedgerEntry[]
let results: Record<string, string>
let mirrorDown: boolean
let submissions: Uint8Array[]
let submitFaults: ('lost-before' | 'lost-after' | 'refused')[]
let balance: bigint
let view: GrantView
let posted: Message[]
let names: Record<string, ResolvedName>

function grantRequest(grantId: string, account: string, budget = '200000'): GrantRequest {
  return {
    v: 1,
    type: 'grant.request',
    grantId,
    lab: LAB,
    title: 'Protein folding baseline runs',
    specUri: 'https://example.org/specs/p.md',
    specHash: 'a1'.repeat(32),
    plan: [
      {
        provider: NODE_1,
        model: 'llama',
        calls: Number(BigInt(budget) / 2_500n),
        unitPrice: '2500',
      },
    ],
    budget,
    fundBy: 1_896_400_000,
    spendBy: 1_897_000_000,
    account,
  }
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'probono-fund-'))
  clock = { t: Date.now() }
  ledger = []
  results = {}
  mirrorDown = false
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
  names = {
    [LAB]: { account: LAB_ACCOUNT, status: 'active' },
    [NODE_1]: { account: '0.0.11718303', status: 'active', endpoint: ENDPOINT },
  }
})

afterEach(async () => {
  await chmod(dir, 0o700)
})

const feed = (): TopicRead => ({
  messages: [
    {
      sequenceNumber: 3,
      consensusTimestamp: '3.000000001',
      payer: LAB_ACCOUNT,
      message: grantRequest(OTHER_GRANT, OTHER_ACCOUNT),
    },
    {
      sequenceNumber: 4,
      consensusTimestamp: '4.000000001',
      payer: LAB_ACCOUNT,
      message: grantRequest(GRANT_ID, GRANT_ACCOUNT),
    },
    {
      sequenceNumber: 5,
      consensusTimestamp: '5.000000001',
      payer: '0.0.9999',
      message: grantRequest(GRANT_ID, '0.0.7777'),
    },
  ],
  rejected: [],
  nextSequence: 6,
})

function settle(bytes: Uint8Array): void {
  const transfer = Transaction.fromBytes(bytes) as TransferTransaction
  const transactionId = toMirrorTxId(String(transfer.transactionId))
  if (ledger.some((entry) => entry.transactionId === transactionId)) {
    throw new Error('DUPLICATE_TRANSACTION')
  }
  const credits = transfer.tokenTransfers.get(config.usdc.tokenId)
  const [to, amount] =
    [...(credits ?? new Map())].find(([, value]) => BigInt(value.toString()) > 0n) ?? []
  ledger.push({
    transactionId,
    amount: BigInt(amount?.toString() ?? '0'),
    memo: transfer.transactionMemo,
    to: String(to),
  })
  balance += BigInt(amount?.toString() ?? '0')
}

const mirrorFetch = (async (input: string | URL) => {
  const url = new URL(String(input))
  if (mirrorDown && url.pathname.startsWith('/api/v1/transactions/')) {
    return json({ _status: { messages: [{ message: 'down' }] } }, 503)
  }
  if (url.pathname === `/api/v1/accounts/${GRANT_ACCOUNT}`) {
    return grantAccountAnswer({ policy, lab, refund })
  }
  if (url.pathname === `/api/v1/accounts/${GRANT_ACCOUNT}/tokens`) {
    return json({ tokens: [{ token_id: config.usdc.tokenId, balance: Number(balance) }] })
  }
  const transactionId = url.pathname.split('/').at(-1) ?? ''
  const found = ledger.find((entry) => entry.transactionId === transactionId)
  if (!found) return notFound()
  return json(
    mirrorTransaction(transactionId, results[transactionId] ?? 'SUCCESS', {
      account: found.to,
      amount: Number(found.amount),
    }),
  )
}) as typeof fetch

function deps(overrides: Partial<FundDeps> = {}): FundDeps {
  return {
    donor: { accountId: DONOR_ACCOUNT, privateKey: donorKey },
    donorName: 'donor-a.probono.eth',
    readFeed: async () => feed(),
    grant: async () => view,
    resolve: async (name) => names[name] ?? null,
    quote: async () => sampleQuote({ amount: 2_500n, payTo: '0.0.11718303' }),
    policyKeyHex: policy.toStringRaw(),
    submit: async (bytes) => {
      submissions.push(bytes)
      const fault = submitFaults.shift()
      if (fault === 'lost-before') throw new Error('connection reset before the node answered')
      if (fault === 'refused')
        throw new ToolsError('funding_failed', 'the network refused the transfer: BUSY')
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
    now: () => clock.t,
    sleep: async (ms) => {
      clock.t += ms
    },
    ...overrides,
  }
}

async function priorGift(overrides: Partial<Donation> = {}): Promise<Donation> {
  const gift = {
    grantId: GRANT_ID,
    account: GRANT_ACCOUNT,
    transactionId: `${DONOR_ACCOUNT}-${Math.floor(clock.t / 1000) - 60}-000000001`,
    amount: 10_000n,
    lapsesAt: Math.floor(clock.t / 1000) + 60,
    ...overrides,
  }
  await recordDonation(join(dir, 'donations.json'), gift)
  return { ...gift, status: 'pending', at: '' }
}

function onLedger(transactionId: string, amount: bigint, to = GRANT_ACCOUNT): void {
  ledger.push({ transactionId, amount, memo: GRANT_ID, to })
}

async function statusOf(transactionId: string) {
  const donations = await readDonations(join(dir, 'donations.json'))
  return donations.find((entry) => entry.transactionId === transactionId)?.status
}

describe('fundGrant', () => {
  it('reads the request for the grant ID, verifies it, and sends within gap and mandate', async () => {
    const funded = await fundGrant({ grantId: GRANT_ID }, deps())
    expect(funded.amount).toBe(50_000n)
    expect(funded.verification.passed).toBe(true)
    expect(funded.verification.sequenceNumber).toBe(4)
    expect(ledger).toEqual([
      { transactionId: funded.transactionId, amount: 50_000n, memo: GRANT_ID, to: GRANT_ACCOUNT },
    ])
    expect(await statusOf(funded.transactionId)).toBe('confirmed')
  })

  it('posts grant.funding for the same grant ID with the five results', async () => {
    const funded = await fundGrant({ grantId: GRANT_ID }, deps())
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
  })

  it('refuses a grant ID with no grant.request on the feed', async () => {
    const error = await failure(fundGrant({ grantId: 'grant-0000000000000000' }, deps()))
    expect(error.reason).toBe('request_invalid')
    expect(submissions).toEqual([])
  })

  it('refuses to send when a check fails, and records nothing', async () => {
    const run = fundGrant(
      { grantId: GRANT_ID },
      deps({ policyKeyHex: PrivateKey.generateED25519().publicKey.toStringRaw() }),
    )
    const error = await failure(run)
    expect(error.reason).toBe('verification_required')
    expect(error.detail).toContain('accountKey')
    expect(submissions).toEqual([])
    expect(await readDonations(join(dir, 'donations.json'))).toEqual([])
  })

  it('refuses with the resolver failure itself when the name directory cannot be read', async () => {
    const resolve = async () => {
      throw new ToolsError('resolver_failed', 'directory unreadable')
    }
    const error = await failure(fundGrant({ grantId: GRANT_ID }, deps({ resolve })))
    expect(error.reason).toBe('resolver_failed')
    expect(submissions).toEqual([])
    expect(await readDonations(join(dir, 'donations.json'))).toEqual([])
  })

  it.each([0n, -1n])('refuses an amount of %s and records nothing', async (amount) => {
    const error = await failure(fundGrant({ grantId: GRANT_ID, amount }, deps()))
    expect(error.reason).toBe('request_invalid')
    expect(submissions).toEqual([])
    expect(await readDonations(join(dir, 'donations.json'))).toEqual([])
  })

  describe('never sends more than the gap', () => {
    it('caps the default amount at the gap read just before sending', async () => {
      view.accepted = 190_000n
      balance = 190_000n
      expect((await fundGrant({ grantId: GRANT_ID }, deps())).amount).toBe(10_000n)
    })

    it('uses the smaller of the signer gap and the ledger gap', async () => {
      balance = 195_000n
      expect((await fundGrant({ grantId: GRANT_ID }, deps())).amount).toBe(5_000n)
    })

    it('refuses an explicit amount above the gap', async () => {
      balance = 195_000n
      const error = await failure(fundGrant({ grantId: GRANT_ID, amount: 5_001n }, deps()))
      expect(error.reason).toBe('over_gap')
      expect(submissions).toEqual([])
    })

    it('refuses a grant that is no longer open', async () => {
      view.state = 'active'
      const error = await failure(fundGrant({ grantId: GRANT_ID }, deps()))
      expect(error.reason).toBe('grant_not_open')
    })
  })

  describe('a limit from the caller', () => {
    it('caps the default amount below the gap and the mandate', async () => {
      const funded = await fundGrant({ grantId: GRANT_ID, limit: 7_000n }, deps())
      expect(funded.amount).toBe(7_000n)
      expect(ledger.map((entry) => entry.amount)).toEqual([7_000n])
    })

    it('does not raise the amount above the gap', async () => {
      balance = 195_000n
      expect((await fundGrant({ grantId: GRANT_ID, limit: 40_000n }, deps())).amount).toBe(5_000n)
    })

    it('refuses an explicit amount above the limit and records nothing', async () => {
      const error = await failure(
        fundGrant({ grantId: GRANT_ID, amount: 8_000n, limit: 7_000n }, deps()),
      )
      expect(error.reason).toBe('over_max_amount')
      expect(submissions).toEqual([])
      expect(await readDonations(join(dir, 'donations.json'))).toEqual([])
    })

    it.each([0n, -1n])('refuses a limit of %s', async (limit) => {
      const error = await failure(fundGrant({ grantId: GRANT_ID, limit }, deps()))
      expect(error.reason).toBe('over_max_amount')
      expect(submissions).toEqual([])
    })
  })

  describe('refuses to exceed each mandate limit', () => {
    it('maxPerGrant', async () => {
      const error = await failure(fundGrant({ grantId: GRANT_ID, amount: 50_001n }, deps()))
      expect(error.reason).toBe('mandate_exceeded')
      expect(error.detail).toContain('maxPerGrant')
    })

    it('maxSharePercent', async () => {
      const mandate = { maxPerGrant: 500_000n, maxSharePercent: 10, totalBudget: 900_000n }
      const error = await failure(
        fundGrant({ grantId: GRANT_ID, amount: 20_001n }, deps({ mandate })),
      )
      expect(error.reason).toBe('mandate_exceeded')
      expect(error.detail).toContain('maxSharePercent')
    })

    it('totalBudget, counting a pending gift to another grant', async () => {
      await priorGift({ grantId: OTHER_GRANT, account: OTHER_ACCOUNT, amount: 100_000n })
      const error = await failure(fundGrant({ grantId: GRANT_ID, amount: 20_001n }, deps()))
      expect(error.reason).toBe('mandate_exceeded')
      expect(error.detail).toContain('totalBudget')
      expect((await fundGrant({ grantId: GRANT_ID }, deps())).amount).toBe(20_000n)
    })
  })

  describe('a retry after a network failure moves the money once', () => {
    it('when the first submission never reached the network', async () => {
      submitFaults = ['lost-before']
      const funded = await fundGrant({ grantId: GRANT_ID }, deps())
      expect(submissions).toHaveLength(2)
      expect(Buffer.from(submissions[1] ?? []).equals(Buffer.from(submissions[0] ?? []))).toBe(true)
      expect(ledger.map((entry) => entry.transactionId)).toEqual([funded.transactionId])
    })

    it('when the first submission landed but its answer was lost', async () => {
      submitFaults = ['lost-after']
      const funded = await fundGrant({ grantId: GRANT_ID }, deps())
      expect(submissions).toHaveLength(2)
      expect(ledger).toHaveLength(1)
      expect(ledger[0]?.transactionId).toBe(funded.transactionId)
    })
  })

  describe('a gift stays pending until the Mirror Node answers definitely', () => {
    it('stays pending, with the last submit error, when the transfer never shows', async () => {
      const run = fundGrant(
        { grantId: GRANT_ID },
        deps({
          submit: async (bytes) => {
            submissions.push(bytes)
            throw new Error(`connection refused #${submissions.length}`)
          },
        }),
      )
      const error = await failure(run)
      expect(error.reason).toBe('funding_unconfirmed')
      expect(error.transactionId).toMatch(/^0\.0\.8008-/)
      expect(error.detail).toContain('connection refused #3')
      expect(await statusOf(error.transactionId ?? '')).toBe('pending')
      expect(posted).toEqual([])
    })

    it('stays pending after a network refusal; only the Mirror Node decides', async () => {
      submitFaults = ['refused']
      const error = await failure(fundGrant({ grantId: GRANT_ID }, deps()))
      expect(submissions).toHaveLength(1)
      expect(error.reason).toBe('funding_unconfirmed')
      expect(error.detail).toContain('BUSY')
      expect(await statusOf(error.transactionId ?? '')).toBe('pending')
    })

    it('is failed when the Mirror Node shows another result', async () => {
      const run = fundGrant(
        { grantId: GRANT_ID },
        deps({
          submit: async (bytes) => {
            settle(bytes)
            const last = ledger.at(-1)
            if (last) results[last.transactionId] = 'INSUFFICIENT_TOKEN_BALANCE'
          },
        }),
      )
      const error = await failure(run)
      expect(error.reason).toBe('funding_failed')
      expect(error.detail).toContain('INSUFFICIENT_TOKEN_BALANCE')
      expect(await statusOf(error.transactionId ?? '')).toBe('failed')
    })

    it('stays pending with mirror_error when the Mirror Node keeps failing', async () => {
      mirrorDown = true
      const error = await failure(fundGrant({ grantId: GRANT_ID }, deps()))
      expect(error.reason).toBe('mirror_error')
      expect(error.transactionId).toMatch(/^0\.0\.8008-/)
      expect(error.amount).toBe(50_000n)
      expect(await statusOf(error.transactionId ?? '')).toBe('pending')
    })
  })

  describe('settles this grant’s pending gifts first', () => {
    it('confirms a pending gift the Mirror Node shows as SUCCESS, then gives', async () => {
      const gift = await priorGift({ amount: 10_000n })
      onLedger(gift.transactionId, 10_000n)
      const funded = await fundGrant({ grantId: GRANT_ID }, deps())
      expect(await statusOf(gift.transactionId)).toBe('confirmed')
      expect(funded.amount).toBe(40_000n)
    })

    it('fails a pending gift the Mirror Node shows with another result', async () => {
      const gift = await priorGift()
      onLedger(gift.transactionId, 10_000n)
      results[gift.transactionId] = 'INVALID_SIGNATURE'
      await fundGrant({ grantId: GRANT_ID }, deps())
      expect(await statusOf(gift.transactionId)).toBe('failed')
    })

    it('refuses to give while a gift not yet shown could still appear', async () => {
      const gift = await priorGift({ lapsesAt: Math.floor(clock.t / 1000) - 60 })
      const error = await failure(fundGrant({ grantId: GRANT_ID }, deps()))
      expect(error.reason).toBe('funding_pending')
      expect(error.transactionId).toBe(gift.transactionId)
      expect(error.amount).toBeUndefined()
      expect(submissions).toEqual([])
      expect(await statusOf(gift.transactionId)).toBe('pending')
    })

    it('fails a gift not shown five minutes after its validity ended, then gives', async () => {
      const lapsed = Math.floor((clock.t - PENDING_GRACE_MS) / 1000) - 1
      const gift = await priorGift({ lapsesAt: lapsed })
      const funded = await fundGrant({ grantId: GRANT_ID }, deps())
      expect(await statusOf(gift.transactionId)).toBe('failed')
      expect(funded.amount).toBe(50_000n)
    })

    it('refuses while the Mirror Node cannot answer for a pending gift', async () => {
      const gift = await priorGift()
      mirrorDown = true
      const error = await failure(fundGrant({ grantId: GRANT_ID }, deps()))
      expect(error.reason).toBe('funding_pending')
      expect(error.transactionId).toBe(gift.transactionId)
    })

    it('leaves another grant’s pending gift alone', async () => {
      const gift = await priorGift({ grantId: OTHER_GRANT, account: OTHER_ACCOUNT })
      await fundGrant({ grantId: GRANT_ID }, deps())
      expect(await statusOf(gift.transactionId)).toBe('pending')
    })
  })

  describe('the donation lock', () => {
    it('refuses while another run holds the lock, and sends nothing', async () => {
      await writeFile(join(dir, 'donations.json.lock'), 'held')
      const error = await failure(fundGrant({ grantId: GRANT_ID }, deps()))
      expect(error.reason).toBe('donations_locked')
      expect(submissions).toEqual([])
    })

    it('releases the lock when the run ends', async () => {
      await fundGrant({ grantId: GRANT_ID }, deps())
      expect(await readdir(dir)).not.toContain('donations.json.lock')
      view.accepted = 55_000n
      balance = 55_000n
      await priorGift({ grantId: OTHER_GRANT, account: OTHER_ACCOUNT, amount: 0n })
      expect(await readdir(dir)).not.toContain('donations.json.lock')
    })
  })

  it('carries the transfer ID when the donation record cannot be updated after sending', async () => {
    const run = fundGrant(
      { grantId: GRANT_ID },
      deps({
        submit: async (bytes) => {
          settle(bytes)
          await chmod(dir, 0o500)
        },
      }),
    )
    const error = await failure(run)
    expect(error.reason).toBe('record_failed')
    expect(error.transactionId).toBe(ledger[0]?.transactionId)
  })

  it('reports a failed post after the money moved with the transfer ID', async () => {
    const error = await failure(
      fundGrant(
        { grantId: GRANT_ID },
        deps({
          post: async () => {
            throw new Error('INSUFFICIENT_PAYER_BALANCE')
          },
        }),
      ),
    )
    expect(error.reason).toBe('post_failed')
    expect(error.transactionId).toBe(ledger[0]?.transactionId)
    expect(error.amount).toBe(50_000n)
  })

  describe('a reservation from the caller', () => {
    it('is asked for the exact amount before anything is signed or recorded', async () => {
      const asked: { amount: bigint; recorded: number; submitted: number }[] = []
      const reserve = async (amount: bigint) => {
        asked.push({
          amount,
          recorded: (await readDonations(join(dir, 'donations.json'))).length,
          submitted: submissions.length,
        })
      }
      const funded = await fundGrant({ grantId: GRANT_ID, limit: 30_000n, reserve }, deps())
      expect(asked).toEqual([{ amount: 30_000n, recorded: 0, submitted: 0 }])
      expect(funded.amount).toBe(30_000n)
    })

    it('stops the gift when it refuses, recording and sending nothing', async () => {
      const refusal = new Error('session ceiling')
      const reserve = () => {
        throw refusal
      }
      const error = await fundGrant({ grantId: GRANT_ID, reserve }, deps()).catch(
        (caught) => caught,
      )
      expect(error).toBe(refusal)
      expect(submissions).toEqual([])
      expect(await readDonations(join(dir, 'donations.json'))).toEqual([])
    })
  })
})
