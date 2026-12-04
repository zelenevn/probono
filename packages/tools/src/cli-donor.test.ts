import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PrivateKey, Transaction } from '@hiero-ledger/sdk'
import {
  config,
  type GrantRequest,
  type Message,
  type TopicRead,
  toMirrorTxId,
} from '@probono/shared'
import { beforeEach, describe, expect, it } from 'vitest'
import { ENDPOINT, PAY_TO } from '../test/support/fixtures.ts'
import { grantKeyList, mirrorKeyOf } from '../test/support/grant-payments.ts'
import { FakeWorld, json, mirrorTransaction, notFound } from '../test/support/world.ts'
import { type CliContext, runCli } from './cli.ts'
import type { GrantView, SignerClient } from './signer-client.ts'

const policy = PrivateKey.generateED25519().publicKey
const lab = PrivateKey.generateED25519().publicKey
const refund = PrivateKey.generateED25519().publicKey
const donorKey = PrivateKey.generateED25519()
const LAB = 'lab-a.probono.eth'
const LAB_ACCOUNT = '0.0.4004'
const DONOR_ACCOUNT = '0.0.8008'
const GRANT_ID = 'grant-0011223344556677'
const GRANT_ACCOUNT = '0.0.5005'
const NODE_1 = 'node-1.probono.eth'

const grantRequest: GrantRequest = {
  v: 1,
  type: 'grant.request',
  grantId: GRANT_ID,
  lab: LAB,
  title: 'Protein folding baseline runs',
  specUri: 'https://example.org/specs/p.md',
  specHash: 'a1'.repeat(32),
  plan: [{ provider: NODE_1, model: 'stub-model', calls: 3, unitPrice: '10000' }],
  budget: '30000',
  fundBy: 1_896_400_000,
  spendBy: 1_897_000_000,
  account: GRANT_ACCOUNT,
}

let world: FakeWorld
let dir: string
let out: string[]
let err: string[]
let posted: Message[]
let settled: { transactionId: string; amount: number }[]
let view: GrantView

beforeEach(async () => {
  world = new FakeWorld()
  dir = await mkdtemp(join(tmpdir(), 'probono-cli-donor-'))
  out = []
  err = []
  posted = []
  settled = []
  view = {
    grantId: GRANT_ID,
    account: GRANT_ACCOUNT,
    state: 'open',
    accepted: 0n,
    spent: 0n,
    terms: { budget: 30_000n, fundBy: grantRequest.fundBy, spendBy: grantRequest.spendBy },
  }
  await writeFile(
    join(dir, 'names.json'),
    JSON.stringify({
      block: 1,
      providers: {
        [NODE_1]: { account: PAY_TO, status: 'active', endpoint: ENDPOINT },
        [LAB]: { account: LAB_ACCOUNT, status: 'active' },
      },
    }),
  )
  await writeFile(
    join(dir, 'mandate.json'),
    JSON.stringify({ maxPerGrantUsdc: '0.02', maxSharePercent: 100, totalBudgetUsdc: '1' }),
  )
})

const feed: TopicRead = {
  messages: [
    {
      sequenceNumber: 5,
      consensusTimestamp: '1796375000.000000001',
      payer: LAB_ACCOUNT,
      message: grantRequest,
    },
  ],
  rejected: [],
  nextSequence: 6,
}

const signer = { grant: async () => view } as unknown as SignerClient

const fetchAll = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input))
  if (url.origin === config.mirrorNodeUrl) {
    if (url.pathname === `/api/v1/accounts/${GRANT_ACCOUNT}`) {
      return json({ key: mirrorKeyOf(grantKeyList({ policy, lab, refund })) })
    }
    if (url.pathname === `/api/v1/accounts/${GRANT_ACCOUNT}/tokens`) {
      return json({ tokens: [], links: { next: null } })
    }
    const transactionId = url.pathname.split('/').at(-1) ?? ''
    const found = settled.find((entry) => entry.transactionId === transactionId)
    if (!found) return notFound()
    return json(
      mirrorTransaction(transactionId, 'SUCCESS', { account: GRANT_ACCOUNT, amount: found.amount }),
    )
  }
  return world.fetch(input, init)
}) as typeof fetch

function context(env: Record<string, string> = {}): CliContext {
  return {
    env: {
      AGENT_ACCOUNT_ID: DONOR_ACCOUNT,
      AGENT_ACCOUNT_KEY: donorKey.toStringDer(),
      AGENT_ENS_NAME: 'donor-a.probono.eth',
      PROBONO_POLICY_KEY: policy.toStringRaw(),
      PROBONO_NAME_DIRECTORY: join(dir, 'names.json'),
      PROBONO_DONOR_MANDATE: join(dir, 'mandate.json'),
      PROBONO_DONATIONS_PATH: join(dir, 'donations.json'),
      POLICY_SIGNER_URL: 'http://signer.test',
      ...env,
    },
    fetch: fetchAll,
    signer,
    readTopic: async (_topicId, fromSequence) => ({
      ...feed,
      messages: feed.messages.filter((entry) => entry.sequenceNumber >= fromSequence),
    }),
    submit: async (bytes) => {
      const transaction = Transaction.fromBytes(bytes)
      settled.push({
        transactionId: toMirrorTxId(String(transaction.transactionId)),
        amount: 20_000,
      })
    },
    post: async (message) => {
      posted.push(message)
      return { txId: '0.0.8008-1796375000-000000002', sequenceNumber: 9 }
    },
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
  }
}

describe('probono list-requests', () => {
  it('lists the requests after a sequence number with state and gap', async () => {
    expect(await runCli(['list-requests', '--after', '4'], context())).toBe(0)
    const text = out.join('\n')
    expect(text).toContain(`#5 ${GRANT_ID}`)
    expect(text).toContain('state open, gap 0.03 USDC of 0.03 USDC')
    expect(text).toContain('next        6')
  })
})

describe('probono verify-request', () => {
  it('prints the five results', async () => {
    expect(await runCli(['verify-request', '--grant', GRANT_ID], context())).toBe(0)
    const text = out.join('\n')
    for (const name of ['labName', 'accountKey', 'providers', 'budget', 'mandate']) {
      expect(text).toMatch(new RegExp(`${name} +pass`))
    }
  })

  it('exits 1 and names the failed check', async () => {
    const code = await runCli(
      ['verify-request', '--grant', GRANT_ID],
      context({ PROBONO_POLICY_KEY: PrivateKey.generateED25519().publicKey.toStringRaw() }),
    )
    expect(code).toBe(1)
    expect(out.join('\n')).toMatch(/accountKey +FAIL grant_key_invalid: policy_key_mismatch/)
  })

  it('refuses a grant ID with no grant.request on the feed', async () => {
    expect(await runCli(['verify-request', '--grant', 'grant-ffffffffffffffff'], context())).toBe(1)
    expect(err.join('\n')).toContain('error request_invalid')
  })
})

describe('probono fund-grant', () => {
  it('verifies, sends within the mandate, and posts grant.funding', async () => {
    expect(await runCli(['fund-grant', '--grant', GRANT_ID], context())).toBe(0)
    expect(err).toEqual([])
    const text = out.join('\n')
    expect(text).toMatch(/budget +pass/)
    expect(text).toContain('funded      0.02 USDC')
    expect(text).toMatch(/transfer {4}0\.0\.8008-\d+-\d{9}/)
    expect(text).toContain('https://hashscan.io/testnet/transaction/0.0.8008-1796375000-000000002')
    expect(posted).toEqual([expect.objectContaining({ type: 'grant.funding', amount: '20000' })])
  })

  it('refuses to send when a check fails', async () => {
    const code = await runCli(
      ['fund-grant', '--grant', GRANT_ID],
      context({ PROBONO_POLICY_KEY: PrivateKey.generateED25519().publicKey.toStringRaw() }),
    )
    expect(code).toBe(1)
    expect(err.join('\n')).toContain('error verification_required: checks failed: accountKey')
    expect(settled).toEqual([])
  })

  it('refuses an explicit amount above the mandate', async () => {
    expect(await runCli(['fund-grant', '--grant', GRANT_ID, '--amount', '0.03'], context())).toBe(1)
    expect(err.join('\n')).toContain('error mandate_exceeded')
    expect(settled).toEqual([])
  })
})
