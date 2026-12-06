import { describe, expect, it, vi } from 'vitest'
import {
  appliedServing,
  earnings,
  failing,
  proposedServing,
  SERVE_ID,
  successes,
  testRuntime,
} from '../test/fakes.ts'
import type { Backend } from './backend.ts'
import { loadConfig, toolsEnv } from './config.ts'
import { providerTools } from './provider-tools.ts'
import { callTool } from './tools.ts'

function provider(backend: Partial<Backend> = successes(), options = {}) {
  return testRuntime(providerTools, backend, { config: { role: 'provider' }, ...options })
}

const GRANT = 'grant-0123456789abcdef'

describe('the provider tools', () => {
  it('market_snapshot gives the figures per model in USDC, naming unreachable providers', async () => {
    const { runtime } = provider()
    const result = await callTool('market_snapshot', {}, runtime)
    expect(result).toMatchObject({
      ok: true,
      data: {
        lookbackHours: 24,
        referenceTierTokens: 512,
        models: [
          {
            model: 'llama3.2:3b',
            paidCalls: 48,
            avgOutTokens: 120,
            openCalls: 2,
            planPricesUsdc: ['0.002'],
            competitors: [{ provider: 'other.providers.probono.eth', unitPriceUsdc: '0.002' }],
          },
        ],
        unreachable: [{ provider: 'mute.providers.probono.eth' }],
      },
    })
    expect(runtime.session.calls).toBe(0)
  })

  it('node_capacity gives the machine, its models and their speeds', async () => {
    const { runtime } = provider()
    expect(await callTool('node_capacity', {}, runtime)).toMatchObject({
      ok: true,
      data: {
        totalMemoryGb: '34.36',
        installedCatalog: ['llama3.2:3b'],
        speeds: [
          { model: 'llama3.2:3b', tokensPerSecond: 32, source: 'measured' },
          { model: 'llama3.1:8b', tokensPerSecond: 12.8, source: 'estimated' },
        ],
      },
    })
  })

  it('propose_serving passes the hints on and returns the decision with its prices', async () => {
    const proposeServing = vi.fn(async () => proposedServing)
    const { runtime } = provider({ proposeServing })
    const result = await callTool(
      'propose_serving',
      { hints: [{ grant_id: GRANT, model: 'qwen2.5-coder:7b', reason: 'Code review.' }] },
      runtime,
    )
    expect(proposeServing).toHaveBeenCalledWith([
      { grantId: GRANT, model: 'qwen2.5-coder:7b', reason: 'Code review.' },
    ])
    expect(result).toMatchObject({
      ok: true,
      data: {
        decisionId: SERVE_ID,
        verdict: 'serve',
        model: 'llama3.2:3b',
        pricesUsdc: [
          { maxOutputTokens: 256, usdc: '0.00095' },
          { maxOutputTokens: 512, usdc: '0.0019' },
        ],
        expected: { callsPerHour: '1.000', profitPerHourUsdc: '0.0009' },
        ranking: [
          { model: 'llama3.2:3b', unitPriceUsdc: '0.0019', profitPerHourUsdc: '0.0009' },
          { model: 'llama3.1:8b', infeasibleReason: 'no_benchmark', profitPerHourUsdc: null },
        ],
      },
    })
    if (result.ok) expect(String(result.data.next)).toMatch(/apply_serving/)
  })

  it('propose_serving works without hints', async () => {
    const proposeServing = vi.fn(async () => proposedServing)
    const { runtime } = provider({ proposeServing })
    expect(await callTool('propose_serving', {}, runtime)).toMatchObject({ ok: true })
    expect(proposeServing).toHaveBeenCalledWith([])
  })

  it.each([
    ['a hint without a reason', { hints: [{ grant_id: GRANT, model: 'm' }] }],
    ['a reason too long', { hints: [{ grant_id: GRANT, model: 'm', reason: 'x'.repeat(201) }] }],
    ['a malformed grant ID', { hints: [{ grant_id: 'g', model: 'm', reason: 'r' }] }],
  ])('propose_serving refuses %s', async (_name, args) => {
    const { runtime } = provider()
    expect(await callTool('propose_serving', args, runtime)).toMatchObject({
      ok: false,
      reason: 'input_invalid',
    })
  })

  it('propose_serving passes a refused hint on as a refusal', async () => {
    const { runtime } = provider(failing('proposeServing', 'request_invalid'))
    expect(await callTool('propose_serving', {}, runtime)).toMatchObject({
      ok: false,
      reason: 'request_invalid',
    })
  })

  it('serving_status says what is served and whether the gateway answers', async () => {
    const { runtime } = provider()
    expect(await callTool('serving_status', {}, runtime)).toMatchObject({
      ok: true,
      data: { serving: null, gateway: { reachable: false, url: 'http://127.0.0.1:8093' } },
    })
  })

  it('the readers still work while the agent is paused', async () => {
    const { runtime } = provider(successes(), { paused: true })
    for (const tool of ['market_snapshot', 'node_capacity', 'propose_serving', 'serving_status']) {
      expect(await callTool(tool, {}, runtime)).toMatchObject({ ok: true })
    }
  })
})

describe('the provider role settings', () => {
  it('accepts the provider role and keeps its files in the data folder', () => {
    const env = { AGENT_ROLE: 'provider', AGENT_DATA_DIR: '/data/provider-agent' }
    const config = loadConfig(env)
    expect(config.role).toBe('provider')
    expect(toolsEnv(env, config).PROBONO_PROVIDER_DIR).toBe('/data/provider-agent/provider')
  })
})

describe('apply_serving', () => {
  const args = { decision_id: SERVE_ID }

  it('applies a decision, logged before and after, as one call of the session', async () => {
    const applyServing = vi.fn(async () => appliedServing)
    const { runtime, decisions } = provider({ applyServing })
    const result = await callTool('apply_serving', args, runtime)
    expect(applyServing).toHaveBeenCalledWith(SERVE_ID)
    expect(result).toMatchObject({
      ok: true,
      data: {
        decisionId: SERVE_ID,
        model: 'llama3.2:3b',
        changed: true,
        pricesUsdc: [{ maxOutputTokens: 512, usdc: '0.0019' }],
        gateway: { reachable: true, referencePriceUsdc: '0.0019', payTo: '0.0.100' },
      },
    })
    if (result.ok) expect(JSON.stringify(result.data.ownerTodo)).toMatch(/models record/)
    expect(decisions.map((entry) => [entry.tool, entry.stage])).toEqual([
      ['apply_serving', 'before'],
      ['apply_serving', 'after'],
    ])
    expect(runtime.session.calls).toBe(1)
  })

  it('is refused while the agent is paused, and nothing is applied', async () => {
    const applyServing = vi.fn(async () => appliedServing)
    const { runtime, decisions } = provider({ applyServing }, { paused: true })
    expect(await callTool('apply_serving', args, runtime)).toMatchObject({
      ok: false,
      reason: 'agent_paused',
    })
    expect(applyServing).not.toHaveBeenCalled()
    expect(decisions.map((entry) => entry.reason)).toEqual(['agent_paused'])
  })

  it('is refused when the session has no calls left', async () => {
    const applyServing = vi.fn(async () => appliedServing)
    const { runtime } = provider(
      { applyServing },
      { config: { role: 'provider', sessionMaxCalls: 0 } },
    )
    expect(await callTool('apply_serving', args, runtime)).toMatchObject({
      ok: false,
      reason: 'session_call_ceiling',
    })
    expect(applyServing).not.toHaveBeenCalled()
  })

  it('is refused when the line before it cannot be logged', async () => {
    const applyServing = vi.fn(async () => appliedServing)
    const { runtime } = provider(
      { applyServing },
      { logFails: (decision: { stage: string }) => decision.stage === 'before' },
    )
    expect(await callTool('apply_serving', args, runtime)).toMatchObject({
      ok: false,
      reason: 'decision_log_failed',
    })
    expect(applyServing).not.toHaveBeenCalled()
    expect(runtime.session.calls).toBe(0)
  })

  it.each([
    'decision_unknown',
    'decision_superseded',
    'decision_not_serve',
    'decision_stale',
    'policy_changed',
    'model_unavailable',
    'decision_changed',
    'apply_failed',
  ] as const)('passes %s on with its next step, and the call still counts', async (reason) => {
    const { runtime } = provider(failing('applyServing', reason))
    const result = await callTool('apply_serving', args, runtime)
    expect(result).toMatchObject({ ok: false, reason })
    if (!result.ok) expect(result.next.length).toBeGreaterThan(20)
    expect(runtime.session.calls).toBe(1)
  })

  it('refuses a decision ID that is not one', async () => {
    const { runtime } = provider()
    expect(await callTool('apply_serving', { decision_id: 'swap-01' }, runtime)).toMatchObject({
      ok: false,
      reason: 'input_invalid',
    })
  })
})

describe('provider_earnings', () => {
  it('reports the ledger’s revenue and fees since the decision beside the owner’s cost', async () => {
    const providerEarnings = vi.fn(async () => earnings)
    const { runtime } = provider({ providerEarnings })
    const result = await callTool('provider_earnings', {}, runtime)
    expect(providerEarnings).toHaveBeenCalledWith(24)
    expect(result).toMatchObject({
      ok: true,
      data: {
        sinceHours: 24,
        sinceDecision: {
          from: '2026-12-04T10:00:00.000Z',
          revenue: { usdc: '0.0029', credits: 2, kind: 'ledger fact' },
          fees: { hbar: '0.01', usdc: '0.00042', transactions: 3 },
          feePerCreditUsdc: '0.00021',
          cost: { usdc: '0.002', kind: 'owner’s figure' },
          profitUsdc: '0.00048',
          expected: { profitUsdc: '0.0018', calls: '2.000' },
        },
        beforeDecision: { revenueUsdc: '0.117', credits: 117, note: 'not part of the profit' },
        exchangeRate: { centEquivalent: 126_000, hbarEquivalent: 30_000 },
        warnings: ['The observed fee per credit is above the policy’s.'],
      },
    })
    expect(runtime.session.calls).toBe(0)
  })

  it('takes another window', async () => {
    const providerEarnings = vi.fn(async () => earnings)
    const { runtime } = provider({ providerEarnings })
    await callTool('provider_earnings', { since_hours: 6 }, runtime)
    expect(providerEarnings).toHaveBeenCalledWith(6)
    expect(await callTool('provider_earnings', { since_hours: 0 }, runtime)).toMatchObject({
      reason: 'input_invalid',
    })
  })
})
