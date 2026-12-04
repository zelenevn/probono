import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ToolsError, type ToolsReasonCode } from '@probono/tools'
import type { Backend } from '../src/backend.ts'
import type { ServerConfig } from '../src/config.ts'
import type { Decision } from '../src/decision-log.ts'
import { SessionLimits } from '../src/session.ts'
import type { Runtime, ToolSpec } from '../src/tools.ts'

export const GRANT_ID = 'grant-0123456789abcdef'
export const GRANT_ACCOUNT = '0.0.9001'
export const PAY_TX = '0.0.7162784-1796375000-000000001'
export const POST_TX = '0.0.5005-1796375001-000000002'
export const CREATE_TX = '0.0.6006-1796375002-000000003'
export const SECRET =
  '302e020100300506032b657004220420aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'

const view = {
  grantId: GRANT_ID,
  account: GRANT_ACCOUNT,
  state: 'open' as const,
  accepted: 5_000n,
  spent: 0n,
  terms: { budget: 20_000n, fundBy: 1_796_400_000, spendBy: 1_796_500_000 },
}

const request = {
  v: 1 as const,
  type: 'grant.request' as const,
  grantId: GRANT_ID,
  lab: 'lab-a.probono.eth',
  account: GRANT_ACCOUNT,
  title: 'Summaries',
  specUri: 'urn:sha256:00',
  specHash: 'ab'.repeat(32),
  plan: [{ provider: 'node-1.probono.eth', model: 'stub-model', calls: 2, unitPrice: '10000' }],
  budget: '20000',
  fundBy: 1_796_400_000,
  spendBy: 1_796_500_000,
}

const passing = { ok: true, reason: 'fine' }
const checks = {
  labName: passing,
  accountKey: passing,
  providers: passing,
  budget: passing,
  mandate: passing,
}

const verification = {
  sequenceNumber: 4,
  payer: '0.0.4004',
  request,
  grantId: GRANT_ID,
  checkedAt: 0,
  checks,
  passed: true,
  allowed: 15_000n,
}

const paid = {
  answer: 'Three summaries.',
  transactionId: PAY_TX,
  hashscanUrl: 'https://hashscan.io/testnet/transaction/x',
  amount: 10_000n,
  asset: '0.0.429274',
  payTo: '0.0.11718303',
  endpoint: 'http://127.0.0.1:8090/v1/inference',
  reqHash: 'cd'.repeat(32),
  resHash: 'ef'.repeat(32),
  usage: undefined,
  recordPath: undefined,
  warning: undefined,
}

export function successes() {
  return {
    priceOf: async () => ({ unitPrice: 10_000n, account: '0.0.11718303', endpoint: 'http://x' }),
    openGrant: async () => ({
      grantId: GRANT_ID,
      accountId: GRANT_ACCOUNT,
      transactionId: CREATE_TX,
      hashscanUrl: '',
      keyPath: '/keys/grant.json',
    }),
    postRequest: async () => ({
      message: request,
      txId: POST_TX,
      sequenceNumber: 7,
      hashscanUrl: '',
    }),
    grantStatus: async () => view,
    waitForFunding: async () => ({
      view: { ...view, state: 'active' as const, accepted: 20_000n },
      settled: true,
      waitedMs: 12_000,
    }),
    grantCall: async () => ({ ...paid, grantId: GRANT_ID, grantAccount: GRANT_ACCOUNT }),
    postResult: async () => ({
      message: {
        v: 1,
        type: 'grant.result',
        grantId: GRANT_ID,
        resultUri: 'urn:sha256:01',
        resultHash: '01'.repeat(32),
      },
      txId: POST_TX,
      sequenceNumber: 9,
      hashscanUrl: '',
    }),
    checkReceipt: async () => ({
      status: 'matched' as const,
      checkedAt: '',
      sequenceNumber: 3,
      mismatches: [],
    }),
    listRequests: async () => ({
      requests: [
        {
          sequenceNumber: 4,
          consensusTimestamp: '1',
          payer: '0.0.4004',
          request,
          view,
          gap: 15_000n,
          note: null,
        },
      ],
      nextSequence: 5,
    }),
    verifyRequest: async () => ({
      listed: {
        sequenceNumber: 4,
        consensusTimestamp: '1',
        payer: '0.0.4004',
        request,
        view,
        gap: 15_000n,
        note: null,
      },
      verification,
    }),
    fundGrant: async (input: {
      amount?: bigint
      limit?: bigint
      reserve?: (amount: bigint) => void | Promise<void>
    }) => {
      const fits = input.limit !== undefined && input.limit < 15_000n ? input.limit : 15_000n
      const amount = input.amount ?? fits
      await input.reserve?.(amount)
      return {
        grantId: GRANT_ID,
        amount,
        transactionId: PAY_TX,
        hashscanUrl: '',
        verification,
        funding: { txId: POST_TX, sequenceNumber: 8, hashscanUrl: '', message: {} },
      }
    },
    donorStanding: async () => ({
      mandate: { maxPerGrant: 50_000n, maxSharePercent: 50, totalBudget: 100_000n },
      confirmed: 10_000n,
      pending: 0n,
      given: 10_000n,
      totalRoom: 90_000n,
      grants: [{ grantId: GRANT_ID, account: GRANT_ACCOUNT, confirmed: 10_000n, pending: 0n }],
    }),
    namedQuote: async () => ({ amount: 10_000n, payTo: '0.0.11718303' }),
    namedCall: async () => paid,
    usdcBalance: async () => 250_000n,
  }
}

export type FakeBackend = ReturnType<typeof successes>

export function failing(
  method: keyof FakeBackend,
  reason: ToolsReasonCode,
  transactionId?: string,
  amount?: bigint,
) {
  return {
    ...successes(),
    [method]: async () => {
      throw new ToolsError(reason, `failed with ${reason}`, { transactionId, amount })
    },
  }
}

export function testConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
  const dataDir = mkdtempSync(join(tmpdir(), 'probono-tools-'))
  return {
    role: 'lab',
    dataDir,
    pauseFile: join(dataDir, 'PAUSED'),
    decisionLog: join(dataDir, 'decisions.jsonl'),
    sessionMaxUnits: 50_000n,
    sessionMaxCalls: 3,
    waitMaxSeconds: 60,
    secrets: [SECRET],
    ...overrides,
  }
}

export function testRuntime(
  tools: readonly ToolSpec[],
  backend: Partial<FakeBackend> = successes(),
  options: {
    paused?: boolean
    config?: Partial<ServerConfig>
    logFails?: (decision: Decision) => boolean
  } = {},
) {
  const config = testConfig(options.config)
  const decisions: Decision[] = []
  const runtime: Runtime = {
    role: config.role,
    tools,
    backend: { ...successes(), ...backend } as unknown as Backend,
    config,
    session: new SessionLimits(config.sessionMaxUnits, config.sessionMaxCalls),
    isPaused: () => options.paused === true,
    record: async (decision) => {
      if (options.logFails?.(decision)) throw new Error('disk full')
      decisions.push(decision)
    },
    now: () => new Date('2026-12-04T12:00:00.000Z'),
  }
  return { runtime, decisions }
}
