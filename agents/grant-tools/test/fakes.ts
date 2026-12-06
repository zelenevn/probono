import { createHash } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { GrantRequest, TreasuryDecision } from '@probono/shared'
import {
  type AppliedServing,
  type GrantLedger,
  type GrantView,
  type ListedRequest,
  type MarketSnapshot,
  type NodeCapacityReport,
  type PaidCallResult,
  type ProposedServing,
  type ProviderEarnings,
  type Quote,
  type ServingDecision,
  type ServingStatus,
  type SwapAction,
  ToolsError,
  type ToolsReasonCode,
  type TreasuryInputs,
  type Verification,
} from '@probono/tools'
import type { Backend } from '../src/backend.ts'
import type { ServerConfig } from '../src/config.ts'
import type { Decision } from '../src/decision-log.ts'
import { SessionLimits } from '../src/session.ts'
import type { Runtime, ToolSpec } from '../src/tools.ts'

export const GRANT_ID = 'grant-0123456789abcdef'
export const GRANT_ACCOUNT = '0.0.9001'
export const PAY_TO = '0.0.11718303'
export const PAY_TX = '0.0.7162784-1796375000-000000001'
export const POST_TX = '0.0.5005-1796375001-000000002'
export const CREATE_TX = '0.0.6006-1796375002-000000003'
export const SWAP_TX = '0.0.8008-1796375003-000000004'
export const DECISION_ID = 'swap-0123456789abcdef'
export const APPLICATION_ID = 'app-0123456789abcdef'
export const PAIRING_CODE = '7F3K-Q2XM'
export const HBAR = 100_000_000n
export const SECRET =
  '302e020100300506032b657004220420aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'

const ENDPOINT = 'http://127.0.0.1:8090/v1/inference'
const USDC = '0.0.429274'

const view: GrantView = {
  grantId: GRANT_ID,
  account: GRANT_ACCOUNT,
  state: 'open',
  accepted: 5_000n,
  spent: 0n,
  terms: { budget: 20_000n, fundBy: 1_796_400_000, spendBy: 1_796_500_000 },
}

const request: GrantRequest = {
  v: 1,
  type: 'grant.request',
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

const listed: ListedRequest = {
  sequenceNumber: 4,
  consensusTimestamp: '1',
  payer: '0.0.4004',
  request,
  view,
  gap: 15_000n,
  note: null,
}

const passing = { ok: true, reason: 'fine' }

const verification: Verification = {
  sequenceNumber: 4,
  payer: '0.0.4004',
  request,
  grantId: GRANT_ID,
  checkedAt: 0,
  checks: {
    labName: passing,
    accountKey: passing,
    providers: passing,
    budget: passing,
    mandate: passing,
  },
  passed: true,
  allowed: 15_000n,
}

const paid: PaidCallResult = {
  answer: 'Three summaries.',
  transactionId: PAY_TX,
  hashscanUrl: `https://hashscan.io/testnet/transaction/${PAY_TX}`,
  amount: 10_000n,
  asset: USDC,
  payTo: PAY_TO,
  endpoint: ENDPOINT,
  reqHash: 'cd'.repeat(32),
  resHash: 'ef'.repeat(32),
  usage: { promptTokens: 12, completionTokens: 30 },
  recordPath: undefined,
  warning: undefined,
}

const requirements = {
  scheme: 'exact',
  network: 'hedera:testnet' as const,
  asset: USDC,
  amount: '10000',
  payTo: PAY_TO,
  maxTimeoutSeconds: 60,
  extra: { feePayer: '0.0.7162784' },
}

const quote: Quote = {
  endpoint: ENDPOINT,
  network: 'hedera:testnet',
  asset: USDC,
  amount: 10_000n,
  payTo: PAY_TO,
  feePayer: '0.0.7162784',
  maxTimeoutSeconds: 60,
  paymentRequired: {
    x402Version: 2,
    resource: { url: ENDPOINT, description: 'inference', mimeType: 'application/json' },
    accepts: [requirements],
  },
  requirements,
}

export const grantCallResult = { ...paid, grantId: GRANT_ID, grantAccount: GRANT_ACCOUNT }

function posted<M>(message: M, sequenceNumber: number) {
  return { message, txId: POST_TX, sequenceNumber, hashscanUrl: '' }
}

export const SERVE_ID = 'serve-0123456789abcdef'

export const snapshot: MarketSnapshot = {
  readAt: '2026-12-04T12:00:00.000Z',
  lookbackHours: 24,
  referenceTierTokens: 512,
  sources: {
    paid: { source: 'http://indexer.test/receipts', indexedAt: 'r', readAt: 'now' },
    avgOut: { source: 'http://indexer.test/receipts', indexedAt: 'r', readAt: 'now' },
    open: { source: 'http://indexer.test/grants and /receipts', indexedAt: 'g', readAt: 'now' },
    planPrices: { source: 'http://indexer.test/grants', indexedAt: 'g', readAt: 'now' },
    competitors: { source: 'provider names', readAt: 'now' },
    hinted: { source: 'propose_serving hints', readAt: 'now' },
  },
  models: [
    {
      model: 'llama3.2:3b',
      paid: 48,
      avgOut: 120,
      open: 2,
      planPrices: ['2000'],
      competitors: [
        {
          provider: 'other.providers.probono.eth',
          account: '0.0.300',
          endpoint: 'http://other.test/v1/chat/completions',
          unitPrice: '2000',
          readAt: 'now',
        },
      ],
      hinted: 0,
      hints: [],
    },
  ],
  unreachable: [
    { provider: 'mute.providers.probono.eth', endpoint: 'http://mute', detail: 'timed out' },
  ],
  skipped: [],
}

export const capacity: NodeCapacityReport = {
  ollamaUrl: 'http://127.0.0.1:11434',
  totalMemoryBytes: 34_359_738_368,
  installed: ['llama3.2:3b'],
  installedCatalog: ['llama3.2:3b'],
  loaded: [],
  benchmarks: [
    {
      model: 'llama3.2:3b',
      tokensPerSecond: 32,
      measuredAt: '2026-12-04T11:00:00.000Z',
      cached: true,
    },
  ],
  speeds: [
    { model: 'llama3.2:3b', tokensPerSecond: 32, source: 'measured' },
    { model: 'llama3.1:8b', tokensPerSecond: 12.8, source: 'estimated' },
  ],
  estimatedFrom: 'llama3.2:3b',
}

export const servingDecision: ServingDecision = {
  decisionId: SERVE_ID,
  verdict: 'serve',
  reason: null,
  model: 'llama3.2:3b',
  prices: [
    { max_output_tokens: 256, amount: '950' },
    { max_output_tokens: 512, amount: '1900' },
  ],
  maxInFlight: 1,
  referenceTierTokens: 512,
  expected: { callsPerHour: '1.000', profitPerHour: '900' },
  ranking: [
    {
      model: 'llama3.2:3b',
      sizeGb: 2.02,
      speed: { tokensPerSecond: 32, source: 'measured' },
      feasible: true,
      infeasibleReason: null,
      topTier: 512,
      demandPerHour: '2.000',
      share: '0.500',
      unitPrice: '1900',
      capacityPerHour: '300.000',
      expectedPerHour: '1.000',
      profitPerHour: '900',
    },
    {
      model: 'llama3.1:8b',
      sizeGb: 4.92,
      speed: null,
      feasible: false,
      infeasibleReason: 'no_benchmark',
      topTier: null,
      demandPerHour: '0.000',
      share: '1.000',
      unitPrice: '1000',
      capacityPerHour: null,
      expectedPerHour: null,
      profitPerHour: null,
    },
  ],
  policyHash: 'aa'.repeat(32),
  inputsHash: `0123456789abcdef${'cc'.repeat(24)}`,
}

export const proposedServing: ProposedServing = {
  decision: servingDecision,
  decidedAt: '2026-12-04T12:00:00.000Z',
  hints: [],
  snapshot,
  capacity,
  current: null,
  path: `/data/provider/decisions/${SERVE_ID}.json`,
}

export const servingStatus: ServingStatus = {
  serving: null,
  gateway: {
    url: 'http://127.0.0.1:8093',
    reachable: false,
    models: null,
    servesModel: null,
    referencePrice: null,
    payTo: null,
    detail: 'provider_unreachable: connection refused',
  },
}

export const appliedServing: AppliedServing = {
  decisionId: SERVE_ID,
  model: 'llama3.2:3b',
  previousModel: null,
  changed: true,
  prices: [{ max_output_tokens: 512, amount: '1900' }],
  maxInFlight: 1,
  measuredTokensPerSecond: 32,
  pricesPath: '/node/state/prices.json',
  gateway: {
    url: 'http://127.0.0.1:8093',
    reachable: true,
    models: ['llama3.2:3b'],
    servesModel: true,
    referencePrice: '1900',
    payTo: '0.0.100',
    detail: null,
  },
  ownerTodo: [
    'Ask the registry admin to set the models record of me.providers.probono.eth to llama3.2:3b.',
  ],
}

export const earnings: ProviderEarnings = {
  account: '0.0.100',
  sinceHours: 24,
  from: '2026-12-03T12:00:00.000Z',
  until: '2026-12-04T12:00:00.000Z',
  serving: {
    model: 'llama3.2:3b',
    decisionId: SERVE_ID,
    appliedAt: '2026-12-04T10:00:00.000Z',
  },
  sinceDecision: {
    from: '2026-12-04T10:00:00.000Z',
    hours: '2.000',
    revenue: { units: 2_900n, credits: 2, source: 'the Mirror Node (a ledger fact)' },
    fees: {
      tinybar: 1_000_000n,
      transactions: 3,
      usdcUnits: 420n,
      source: 'the Mirror Node (a ledger fact)',
    },
    feePerCreditUnits: 210n,
    cost: { units: 2_000n, costPerHourUsdc: '0.001', source: 'the owner’s costPerHourUsdc' },
    profit: { units: 480n },
    expected: { profitUnits: 1_800n, calls: '2.000', decisionId: SERVE_ID },
  },
  sinceDecisionNote: null,
  beforeDecision: {
    from: '2026-12-03T12:00:00.000Z',
    until: '2026-12-04T10:00:00.000Z',
    revenue: { units: 117_000n, credits: 117 },
    fees: { tinybar: 101_748_988n, transactions: 117, usdcUnits: 42_734n },
    feePerCreditUnits: 366n,
    note: 'not part of the profit',
  },
  exchangeRate: {
    centEquivalent: 126_000,
    hbarEquivalent: 30_000,
    readAt: '2026-12-04T12:00:00.000Z',
    source: 'Hedera’s exchange rate',
  },
  warnings: ['The observed fee per credit is above the policy’s.'],
}

export function successes(): Backend {
  return {
    priceOf: async () => ({ unitPrice: 10_000n, account: PAY_TO, endpoint: ENDPOINT }),
    openGrant: async () => ({
      grantId: GRANT_ID,
      accountId: GRANT_ACCOUNT,
      transactionId: CREATE_TX,
      hashscanUrl: '',
      keyPath: '/keys/grant.json',
    }),
    postRequest: async () => posted(request, 7),
    grantStatus: async () => view,
    waitForFunding: async () => ({
      view: { ...view, state: 'active', accepted: 20_000n },
      settled: true,
      waitedMs: 12_000,
    }),
    grantCall: async () => grantCallResult,
    postResult: async () =>
      posted(
        {
          v: 1,
          type: 'grant.result',
          grantId: GRANT_ID,
          resultUri: 'urn:sha256:01',
          resultHash: '01'.repeat(32),
        },
        9,
      ),
    checkReceipt: async () => ({
      status: 'matched',
      checkedAt: '',
      sequenceNumber: 3,
      mismatches: [],
    }),
    listRequests: async () => ({ requests: [listed], nextSequence: 5 }),
    verifyRequest: async () => ({ listed, verification }),
    fundGrant: async (input) => {
      const fits = input.limit !== undefined && input.limit < 15_000n ? input.limit : 15_000n
      const amount = input.amount ?? fits
      await input.reserve?.(amount)
      return {
        grantId: GRANT_ID,
        amount,
        transactionId: PAY_TX,
        hashscanUrl: '',
        verification,
        funding: posted(
          {
            v: 1,
            type: 'grant.funding',
            grantId: GRANT_ID,
            donor: 'donor-a.probono.eth',
            amount: amount.toString(),
            txId: PAY_TX,
            checks: {
              labName: true,
              accountKey: true,
              providers: true,
              budget: true,
              mandate: true,
            },
          },
          8,
        ),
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
    namedQuote: async () => quote,
    namedCall: async () => paid,
    usdcBalance: async () => 250_000n,
    treasuryQuote: async () => ({
      inputs: treasuryInputs,
      usdcNeeded: 100_000n,
      hbarForNeed: 2n * HBAR,
      referenceUsdcOut: 93_657n,
      quoteDeviationBps: 390n,
      swapped: { ledger: 0n, published: 0n, pending: 0n, counted: 0n },
      pendingSwaps: [],
    }),
    proposeSwap: async (proposal) => ({
      decisionId: DECISION_ID,
      verdict:
        proposal.amount > 5n * HBAR
          ? {
              verdict: 'rejected',
              failedRule: 'max_deviation',
              detail: 'too far from the reference',
            }
          : { verdict: 'approved', minOut: 89_100n },
      inputs: { ...treasuryInputs, quote: { ...treasuryInputs.quote, hbarIn: proposal.amount } },
      decision: posted(decisionMessage(proposal.action, proposal.amount), 10),
    }),
    executeSwap: async (decisionId, reserve) => {
      await reserve(2n * HBAR)
      return {
        decisionId,
        transactionId: SWAP_TX,
        hashscanUrl: '',
        hbarIn: 2n * HBAR,
        usdcOut: 89_500n,
        minOut: 89_100n,
        swap: posted(
          {
            v: 1 as const,
            type: 'treasury.swap' as const,
            decisionId,
            hbarIn: (2n * HBAR).toString(),
            usdcOut: '89500',
            minOut: '89100',
            txId: SWAP_TX,
          },
          11,
        ),
      }
    },
    grantLedger: async () => ledger,
    apply: async (input) => ({
      id: APPLICATION_ID,
      status: 'submitted',
      ensName: `${input.label}.${input.role}s.probono.eth`,
      applicantAccount: '0.0.4004',
      agentAccount: input.agentAccount ?? '0.0.4004',
    }),
    upload: async (kind, grantId, bytes) => ({
      url: `https://platform.example/${kind}s/${grantId}`,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      bytes: bytes.length,
    }),
    applications: async (id) => ({
      account: '0.0.4004',
      applications: [
        {
          id: APPLICATION_ID,
          role: 'lab',
          status: 'name_issued',
          ensName: 'amr-lab.labs.probono.eth',
          submittedAt: '2026-12-04T11:00:00.000Z',
        },
      ].filter((entry) => id === undefined || entry.id === id),
    }),
    startPairing: async (role) => ({
      pending: {
        role,
        code: PAIRING_CODE,
        url: `https://platform.probono-lab.app/connect/${PAIRING_CODE}`,
        fingerprint: 'a1b2-c3d4-e5f6-0718',
        agentPublicKey: 'cd'.repeat(32),
        keyFile: '/keys/agent-cdcdcdcdcdcdcdcd.key',
        platformApiUrl: 'https://platform.example',
        createdAt: '2026-12-04T12:00:00.000Z',
        expiresAt: '2026-12-04T12:15:00.000Z',
      },
      path: '/connections/lab.json',
      replaced: null,
      reused: false,
    }),
    pairingStatus: async () => ({ state: 'not_connected', path: '/connections/lab.json' }),
    marketSnapshot: async () => snapshot,
    nodeCapacity: async () => capacity,
    proposeServing: async () => proposedServing,
    servingStatus: async () => servingStatus,
    applyServing: async () => appliedServing,
    providerEarnings: async () => earnings,
  }
}

export const ledger: GrantLedger = {
  grantId: GRANT_ID,
  account: GRANT_ACCOUNT,
  state: 'active',
  title: 'Summaries',
  budget: 20_000n,
  plan: [{ provider: 'node-1.probono.eth', model: 'stub-model', calls: 2, unitPrice: 10_000n }],
  accepted: 20_000n,
  spent: 10_000n,
  refunded: 0n,
  reserved: 0n,
  payments: [{ transactionId: PAY_TX, amount: 10_000n }],
}

const treasuryInputs: TreasuryInputs = {
  now: 1_796_375_000,
  hbarBalance: 20n * HBAR,
  usdcBalance: 0n,
  requests: [
    { grantId: GRANT_ID, gap: 15_000n, allowed: 15_000n, fundBy: 1_796_400_000, passed: true },
  ],
  quote: { hbarIn: 2n * HBAR, usdcOut: 90_000n, at: 1_796_375_000 },
  reference: { centEquivalent: 140_486, hbarEquivalent: 30_000 },
  swapped24h: 0n,
}

function decisionMessage(action: SwapAction, amount: bigint): TreasuryDecision {
  return {
    v: 1,
    type: 'treasury.decision',
    decisionId: DECISION_ID,
    donor: 'donor-a.probono.eth',
    policyHash: 'aa'.repeat(32),
    inputsHash: 'bb'.repeat(32),
    quote: { hbarIn: amount.toString(), usdcOut: '90000', at: 1_796_375_000 },
    slippageLimit: 100,
    action,
    amount: amount.toString(),
    reason: 'Fund the verified grant.',
    verdict: 'approved',
  }
}

export function failing(
  method: keyof Backend,
  reason: ToolsReasonCode,
  transactionId?: string,
  amount?: bigint,
): Backend {
  const fail = async (): Promise<never> => {
    throw new ToolsError(reason, `failed with ${reason}`, { transactionId, amount })
  }
  return { ...successes(), [method]: fail }
}

export function untouchable(): Backend {
  const touched = async (): Promise<never> => {
    throw new Error('the backend must not be called')
  }
  return {
    priceOf: touched,
    openGrant: touched,
    postRequest: touched,
    grantStatus: touched,
    waitForFunding: touched,
    grantCall: touched,
    postResult: touched,
    checkReceipt: touched,
    listRequests: touched,
    verifyRequest: touched,
    fundGrant: touched,
    donorStanding: touched,
    namedQuote: touched,
    namedCall: touched,
    usdcBalance: touched,
    treasuryQuote: touched,
    proposeSwap: touched,
    executeSwap: touched,
    grantLedger: touched,
    apply: touched,
    upload: touched,
    applications: touched,
    startPairing: touched,
    pairingStatus: touched,
    marketSnapshot: touched,
    nodeCapacity: touched,
    proposeServing: touched,
    servingStatus: touched,
    applyServing: touched,
    providerEarnings: touched,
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
    sessionMaxTinybar: 5n * HBAR,
    sessionMaxCalls: 3,
    waitMaxSeconds: 60,
    names: 'ENS on Sepolia through the public default RPC at ethereum-sepolia-rpc.publicnode.com',
    secrets: [SECRET],
    recordsDir: join(dataDir, 'records'),
    reportsDir: join(dataDir, 'reports'),
    jobDir: null,
    resultBaseUrl: null,
    platformUrl: null,
    ...overrides,
  }
}

export function testRuntime(
  tools: readonly ToolSpec[],
  backend: Partial<Backend> = successes(),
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
    backend: { ...successes(), ...backend },
    config,
    session: new SessionLimits(
      config.sessionMaxUnits,
      config.sessionMaxCalls,
      config.sessionMaxTinybar,
    ),
    isPaused: () => options.paused === true,
    record: async (decision) => {
      if (options.logFails?.(decision)) throw new Error('disk full')
      decisions.push(decision)
    },
    now: () => new Date('2026-12-04T12:00:00.000Z'),
  }
  return { runtime, decisions }
}
