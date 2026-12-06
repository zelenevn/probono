import type { ToolsReasonCode } from '@probono/tools'
import { describe, expect, it } from 'vitest'
import { failing, GRANT_ID, PAY_TX, testRuntime } from '../test/fakes.ts'
import type { Backend } from './backend.ts'
import { buyerTools } from './buyer-tools.ts'
import type { Role } from './config.ts'
import { donorTools } from './donor-tools.ts'
import { labTools } from './lab-tools.ts'
import { toolListing, toolsByRole } from './server.ts'
import { callTool, type ToolSpec } from './tools.ts'

type Case = {
  tool: string
  tools: readonly ToolSpec[]
  args: Record<string, unknown>
  bad: Record<string, unknown>
  method: keyof Backend
  refusals: ToolsReasonCode[]
  check: (data: Record<string, unknown>) => void
}

const resolving: ToolsReasonCode[] = ['resolver_failed', 'name_unresolved', 'provider_not_active']
const quoting: ToolsReasonCode[] = [
  'endpoint_invalid',
  'provider_unreachable',
  'provider_error',
  'quote_invalid',
  'network_not_allowed',
  'asset_not_allowed',
]
const paying: ToolsReasonCode[] = [
  'request_invalid',
  'over_max_amount',
  'payment_invalid',
  'payment_failed',
  'payment_expired',
  'paid_but_no_answer',
  'mirror_error',
  'payer_invalid',
  'aborted',
  'unexpected_error',
]
const signer: ToolsReasonCode[] = ['signer_unreachable', 'signer_error']
const countersigning: ToolsReasonCode[] = [
  'signer_refused',
  'node_copies_differ',
  'transfer_mismatch',
  'fee_payer_mismatch',
  'valid_start_in_future',
  'validity_too_short',
  'policy_signature_missing',
  'unexpected_signature',
]
const question = { provider: 'node-1.probono.eth', model: 'stub-model', prompt: 'Summarise.' }
const plan = [{ provider: 'node-1.probono.eth', model: 'stub-model', calls: 2 }]

const cases: Case[] = [
  {
    tool: 'quote_provider',
    tools: labTools,
    args: { provider: 'node-1.probono.eth', model: 'stub-model' },
    bad: { provider: 'node-1.probono.eth' },
    method: 'priceOf',
    refusals: ['config_invalid', ...resolving, ...quoting, 'request_invalid'],
    check: (data) => expect(data).toMatchObject({ unitPriceUsdc: '0.01', payTo: '0.0.11718303' }),
  },
  {
    tool: 'open_grant',
    tools: labTools,
    args: {},
    bad: { extra: 1 },
    method: 'openGrant',
    refusals: [
      'config_invalid',
      'key_store_failed',
      ...signer,
      'grant_key_invalid',
      'mirror_error',
      'lab_delisted',
      'lab_name_mismatch',
      'lab_name_invalid',
      'lab_key_not_on_account',
      'names_not_from_ens',
      'ens_unavailable',
      'too_many_open_grants',
      'too_many_open_grants_for_lab',
      'too_many_grants_for_lab_today',
    ],
    check: (data) => expect(data).toEqual({ grantId: GRANT_ID, account: '0.0.9001' }),
  },
  {
    tool: 'publish_request',
    tools: labTools,
    args: {
      grant_id: GRANT_ID,
      title: 'Summaries',
      spec: 'Summarise three texts.',
      fund_within_minutes: 10,
      spend_within_minutes: 30,
      plan,
    },
    bad: {
      grant_id: GRANT_ID,
      title: 'Summaries',
      spec: 'S',
      fund_within_minutes: 10,
      spend_within_minutes: 30,
      plan: [],
    },
    method: 'postRequest',
    refusals: [
      'config_invalid',
      'grant_unknown',
      'key_store_failed',
      ...resolving,
      ...quoting,
      'request_invalid',
      'payer_invalid',
      'post_failed',
    ],
    check: (data) => expect(data).toMatchObject({ budgetUsdc: '0.02', sequenceNumber: 7 }),
  },
  {
    tool: 'grant_status',
    tools: labTools,
    args: { grant_id: GRANT_ID },
    bad: { grant_id: 'x' },
    method: 'grantStatus',
    refusals: ['config_invalid', 'quote_invalid', ...signer],
    check: (data) =>
      expect(data).toMatchObject({ state: 'open', gapUsdc: '0.015', budgetUsdc: '0.02' }),
  },
  {
    tool: 'wait_for_funding',
    tools: labTools,
    args: { grant_id: GRANT_ID, wait_seconds: 30 },
    bad: { grant_id: GRANT_ID, wait_seconds: -1 },
    method: 'waitForFunding',
    refusals: ['config_invalid', 'request_invalid', ...signer],
    check: (data) =>
      expect(data).toMatchObject({ state: 'active', settled: true, waitedSeconds: 12 }),
  },
  {
    tool: 'paid_call',
    tools: labTools,
    args: { grant_id: GRANT_ID, ...question, max_usdc: '0.01' },
    bad: { grant_id: GRANT_ID, ...question },
    method: 'grantCall',
    refusals: [
      'config_invalid',
      'grant_unknown',
      'key_store_failed',
      ...resolving,
      ...quoting,
      ...paying,
      ...signer,
      ...countersigning,
    ],
    check: (data) => expect(data).toMatchObject({ answer: 'Three summaries.', paidUsdc: '0.01' }),
  },
  {
    tool: 'post_result',
    tools: labTools,
    args: { grant_id: GRANT_ID, result: 'Three summaries.' },
    bad: { grant_id: GRANT_ID, result: '' },
    method: 'postResult',
    refusals: [
      'grant_unknown',
      'key_store_failed',
      'request_invalid',
      'payer_invalid',
      'post_failed',
    ],
    check: (data) => expect(data).toMatchObject({ grantId: GRANT_ID, sequenceNumber: 9 }),
  },
  {
    tool: 'check_receipt',
    tools: labTools,
    args: { transaction_id: PAY_TX },
    bad: { transaction_id: 'not-a-transaction' },
    method: 'checkReceipt',
    refusals: ['request_invalid', 'record_failed', 'mirror_error'],
    check: (data) => expect(data).toMatchObject({ status: 'matched', sequenceNumber: 3 }),
  },
  {
    tool: 'list_requests',
    tools: donorTools,
    args: {},
    bad: { after_sequence: -1 },
    method: 'listRequests',
    refusals: ['request_invalid', 'mirror_error', ...signer],
    check: (data) =>
      expect(data).toMatchObject({
        nextSequence: 5,
        requests: [{ grantId: GRANT_ID, gapUsdc: '0.015' }],
      }),
  },
  {
    tool: 'verify_request',
    tools: donorTools,
    args: { grant_id: GRANT_ID },
    bad: {},
    method: 'verifyRequest',
    refusals: ['request_invalid', 'config_invalid', 'mirror_error', ...signer],
    check: (data) => expect(data).toMatchObject({ passed: true, failed: [], allowedUsdc: '0.015' }),
  },
  {
    tool: 'fund_grant',
    tools: donorTools,
    args: { grant_id: GRANT_ID, amount_usdc: '0.01' },
    bad: { grant_id: GRANT_ID, amount_usdc: '0' },
    method: 'fundGrant',
    refusals: [
      'request_invalid',
      'config_invalid',
      'payer_invalid',
      'donations_locked',
      'record_failed',
      'funding_pending',
      'verification_required',
      'grant_not_open',
      'over_gap',
      'mandate_exceeded',
      'over_max_amount',
      'funding_failed',
      'funding_unconfirmed',
      'mirror_error',
      'post_failed',
      ...signer,
      'unexpected_error',
    ],
    check: (data) => expect(data).toMatchObject({ givenUsdc: '0.01', account: '0.0.9001' }),
  },
  {
    tool: 'donor_standing',
    tools: donorTools,
    args: {},
    bad: { extra: true },
    method: 'donorStanding',
    refusals: ['config_invalid'],
    check: (data) =>
      expect(data).toMatchObject({
        givenUsdc: '0.01',
        totalRoomUsdc: '0.09',
        session: { roomUsdc: '0.05' },
      }),
  },
  {
    tool: 'quote_question',
    tools: buyerTools,
    args: question,
    bad: { provider: 'node-1.probono.eth', model: 'stub-model' },
    method: 'namedQuote',
    refusals: [...resolving, ...quoting, 'request_invalid'],
    check: (data) => expect(data).toMatchObject({ priceUsdc: '0.01' }),
  },
  {
    tool: 'ask',
    tools: buyerTools,
    args: { ...question, max_usdc: '0.01' },
    bad: { ...question, max_usdc: '-1' },
    method: 'namedCall',
    refusals: [...resolving, ...quoting, ...paying, 'record_failed'],
    check: (data) => expect(data).toMatchObject({ answer: 'Three summaries.', paidUsdc: '0.01' }),
  },
  {
    tool: 'budget',
    tools: buyerTools,
    args: {},
    bad: { extra: 1 },
    method: 'usdcBalance',
    refusals: ['payer_invalid', 'mirror_error'],
    check: (data) =>
      expect(data).toMatchObject({ balanceUsdc: '0.25', session: { maxUsdc: '0.05' } }),
  },
]

const platform: ToolsReasonCode[] = ['config_invalid', 'platform_unreachable', 'platform_error']

for (const tools of [labTools, donorTools, buyerTools]) {
  cases.push(
    {
      tool: 'apply_for_name',
      tools,
      args: {
        role: 'lab',
        label: 'amr-lab',
        fields: { labName: 'AMR Lab', website: 'https://amr.example' },
      },
      bad: { role: 'buyer', label: 'amr-lab' },
      method: 'apply',
      refusals: [...platform, 'request_invalid', 'payer_invalid'],
      check: (data) =>
        expect(data).toEqual({
          applicationId: 'app-0123456789abcdef',
          status: 'submitted',
          ensName: 'amr-lab.labs.probono.eth',
          applicantAccount: '0.0.4004',
          agentAccount: '0.0.4004',
        }),
    },
    {
      tool: 'application_status',
      tools,
      args: { application_id: 'app-0123456789abcdef' },
      bad: { application_id: 'nope' },
      method: 'applications',
      refusals: platform,
      check: (data) =>
        expect(data).toEqual({
          account: '0.0.4004',
          applications: [
            {
              id: 'app-0123456789abcdef',
              role: 'lab',
              status: 'name_issued',
              ensName: 'amr-lab.labs.probono.eth',
              submittedAt: '2026-12-04T11:00:00.000Z',
            },
          ],
        }),
    },
  )
}

const strictInputs = new Set(['open_grant', 'donor_standing', 'budget'])
const noLedgerTransaction = new Set(['apply_for_name'])

describe.each(cases)('$tool', (entry) => {
  const spec = entry.tools.find((tool) => tool.name === entry.tool)
  if (!spec) throw new Error(`no tool ${entry.tool}`)

  it('succeeds and returns structured data', async () => {
    const { runtime, decisions } = testRuntime(entry.tools)
    const result = await callTool(entry.tool, entry.args, runtime)
    if (!result.ok) throw new Error(`refused: ${result.reason} ${result.detail}`)
    entry.check(result.data)
    expect(decisions.map((entry) => entry.stage)).toEqual(
      spec.kind === 'spend' ? ['before', 'after'] : ['after'],
    )
  })

  if (spec.kind !== 'read' && !noLedgerTransaction.has(entry.tool)) {
    it('lists every transaction it made with its HashScan link', async () => {
      const { runtime } = testRuntime(entry.tools)
      const result = await callTool(entry.tool, entry.args, runtime)
      expect(result.transactions.length).toBeGreaterThan(0)
      for (const tx of result.transactions) {
        expect(tx.hashscan).toBe(`https://hashscan.io/testnet/transaction/${tx.id}`)
      }
    })
  }

  it.each(entry.refusals)('returns %s as a result with a next step', async (reason) => {
    const { runtime } = testRuntime(entry.tools, failing(entry.method, reason))
    const result = await callTool(entry.tool, entry.args, runtime)
    expect(result).toMatchObject({ ok: false, reason })
    if (!result.ok) expect(result.next.length).toBeGreaterThan(10)
  })

  if (!strictInputs.has(entry.tool)) {
    it('returns input_invalid for a malformed input', async () => {
      const { runtime } = testRuntime(entry.tools)
      expect(await callTool(entry.tool, entry.bad, runtime)).toMatchObject({
        reason: 'input_invalid',
      })
    })
  }

  if (spec.kind !== 'read') {
    it('returns agent_paused while the pause file exists', async () => {
      const { runtime } = testRuntime(entry.tools, undefined, { paused: true })
      expect(await callTool(entry.tool, entry.args, runtime)).toMatchObject({
        reason: 'agent_paused',
      })
    })
  }

  if (spec.kind === 'spend') {
    it('returns session_spend_ceiling when the session has no room', async () => {
      const { runtime } = testRuntime(entry.tools, undefined, {
        config: { sessionMaxUnits: 5_000n },
      })
      expect(await callTool(entry.tool, entry.args, runtime)).toMatchObject({
        reason: 'session_spend_ceiling',
      })
    })

    it('returns session_call_ceiling when the session has no calls left', async () => {
      const { runtime } = testRuntime(entry.tools, undefined, { config: { sessionMaxCalls: 0 } })
      expect(await callTool(entry.tool, entry.args, runtime)).toMatchObject({
        reason: 'session_call_ceiling',
      })
    })
  }
})

describe('roles', () => {
  const expected: Record<Role, string[]> = {
    lab: [
      'quote_provider',
      'open_grant',
      'publish_request',
      'grant_status',
      'wait_for_funding',
      'paid_call',
      'post_result',
      'check_receipt',
      'job_items',
      'synthesis_prompt',
      'build_report',
      'apply_for_name',
      'application_status',
      'start_pairing',
      'connection_status',
    ],
    donor: [
      'list_requests',
      'verify_request',
      'quote_swap',
      'propose_swap',
      'execute_swap',
      'fund_grant',
      'grant_status',
      'donor_standing',
      'apply_for_name',
      'application_status',
      'start_pairing',
      'connection_status',
    ],
    provider: [
      'market_snapshot',
      'node_capacity',
      'propose_serving',
      'serving_status',
      'apply_serving',
      'provider_earnings',
      'apply_for_name',
      'application_status',
      'start_pairing',
      'connection_status',
    ],
    buyer: [
      'quote_question',
      'ask',
      'budget',
      'apply_for_name',
      'application_status',
      'start_pairing',
      'connection_status',
    ],
  }

  it.each(Object.keys(expected) as Role[])('the %s role exposes exactly its tools', (role) => {
    expect(toolsByRole[role].map((tool) => tool.name)).toEqual(expected[role])
  })

  it('gives the lab no funding tool and the donor no grant-opening or paying tool', () => {
    const lab = toolsByRole.lab.map((tool) => tool.name)
    const donor = toolsByRole.donor.map((tool) => tool.name)
    expect(lab).not.toContain('fund_grant')
    expect(donor).not.toEqual(expect.arrayContaining(['open_grant']))
    expect(donor).not.toContain('paid_call')
    expect(toolsByRole.buyer.map((tool) => tool.name)).not.toContain('fund_grant')
    const provider = toolsByRole.provider.map((tool) => tool.name)
    for (const name of ['fund_grant', 'paid_call', 'open_grant', 'execute_swap', 'ask']) {
      expect(provider).not.toContain(name)
    }
  })

  it('takes no key, file path or check result as input', () => {
    const names = Object.values(toolsByRole).flatMap((tools) =>
      tools.flatMap((tool) => Object.keys(tool.input.shape)),
    )
    for (const name of names) expect(name).not.toMatch(/key|path|file|verification|checks|passed/)
  })
})

describe('the listed input schemas', () => {
  it('do not ask for fields that have a default', () => {
    const paidCall = toolsByRole.lab.find((tool) => tool.name === 'paid_call')
    if (!paidCall) throw new Error('no paid_call')
    const schema = toolListing(paidCall).inputSchema as { required?: string[] }
    expect(schema.required).toEqual(['grant_id', 'provider', 'model', 'prompt', 'max_usdc'])
  })
})

describe('applying for a name', () => {
  const args = { role: 'donor', label: 'amr-fund' }

  it('counts against no ceiling, even when the session has no calls or USDC left', async () => {
    const { runtime, decisions } = testRuntime(labTools, undefined, {
      config: { sessionMaxCalls: 0, sessionMaxUnits: 0n },
    })
    expect(await callTool('apply_for_name', args, runtime)).toMatchObject({ ok: true })
    expect(decisions).toMatchObject([
      { tool: 'apply_for_name', stage: 'after', ok: true, inputs: args },
    ])
  })

  it('logs a refusal while paused, and reading the status still works', async () => {
    const { runtime, decisions } = testRuntime(donorTools, undefined, { paused: true })
    expect(await callTool('apply_for_name', args, runtime)).toMatchObject({
      reason: 'agent_paused',
    })
    expect(await callTool('application_status', {}, runtime)).toMatchObject({ ok: true })
    expect(decisions.map((entry) => [entry.tool, entry.reason])).toEqual([
      ['apply_for_name', 'agent_paused'],
      ['application_status', null],
    ])
  })
})

describe('the signer’s refusals of open_grant', () => {
  it.each([
    ['lab_delisted', /do not retry/i],
    ['lab_name_mismatch', /do not retry/i],
    ['lab_name_invalid', /do not retry/i],
    ['ens_unavailable', /later/i],
    ['too_many_open_grants_for_lab', /wait/i],
    ['too_many_grants_for_lab_today', /wait/i],
  ] as const)('gives %s its own next step', async (reason, next) => {
    const { runtime } = testRuntime(labTools, failing('openGrant', reason))
    const result = await callTool('open_grant', {}, runtime)
    expect(result).toMatchObject({ ok: false, reason })
    if (!result.ok) expect(result.next).toMatch(next)
  })
})
