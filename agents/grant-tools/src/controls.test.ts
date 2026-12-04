import { ToolsError } from '@probono/tools'
import { describe, expect, it, vi } from 'vitest'
import { failing, GRANT_ID, PAY_TX, SECRET, successes, testRuntime } from '../test/fakes.ts'
import { donorTools } from './donor-tools.ts'
import { labTools } from './lab-tools.ts'
import { callTool } from './tools.ts'

const call = {
  grant_id: GRANT_ID,
  provider: 'node-1.probono.eth',
  model: 'stub-model',
  prompt: 'Summarise.',
}

describe('the pause file', () => {
  it.each([
    ['open_grant', {}],
    [
      'publish_request',
      {
        grant_id: GRANT_ID,
        title: 'T',
        spec: 'S',
        fund_within_minutes: 10,
        spend_within_minutes: 10,
        plan: [{ provider: 'node-1.probono.eth', model: 'm', calls: 1 }],
      },
    ],
    ['paid_call', { ...call, max_usdc: '0.01' }],
    ['post_result', { grant_id: GRANT_ID, result: 'R' }],
  ])('refuses %s while it exists, and moves nothing', async (name, args) => {
    const backend = successes()
    const spies = Object.fromEntries(
      Object.entries(backend).map(([key, fn]) => [key, vi.fn(fn)]),
    ) as unknown as typeof backend
    const { runtime, decisions } = testRuntime(labTools, spies, { paused: true })
    const result = await callTool(name, args, runtime)
    expect(result).toMatchObject({ ok: false, reason: 'agent_paused' })
    for (const spy of Object.values(spies)) expect(spy).not.toHaveBeenCalled()
    expect(decisions.map((entry) => entry.reason)).toEqual(['agent_paused'])
  })

  it('refuses fund_grant while it exists', async () => {
    const { runtime } = testRuntime(donorTools, successes(), { paused: true })
    expect(await callTool('fund_grant', { grant_id: GRANT_ID }, runtime)).toMatchObject({
      ok: false,
      reason: 'agent_paused',
    })
  })

  it('keeps reading tools working', async () => {
    const { runtime } = testRuntime(labTools, successes(), { paused: true })
    expect((await callTool('grant_status', { grant_id: GRANT_ID }, runtime)).ok).toBe(true)
    expect((await callTool('wait_for_funding', { grant_id: GRANT_ID }, runtime)).ok).toBe(true)
  })
})

describe('the session ceilings', () => {
  it('refuses a call whose maximum is above what the session has left, before paying', async () => {
    const grantCall = vi.fn(successes().grantCall)
    const { runtime } = testRuntime(labTools, { grantCall })
    const result = await callTool('paid_call', { ...call, max_usdc: '0.06' }, runtime)
    expect(result).toMatchObject({ ok: false, reason: 'session_spend_ceiling' })
    expect(grantCall).not.toHaveBeenCalled()
  })

  it('counts what was spent, so later calls see less room', async () => {
    const { runtime } = testRuntime(labTools)
    expect((await callTool('paid_call', { ...call, max_usdc: '0.04' }, runtime)).ok).toBe(true)
    expect(runtime.session.spent).toBe(10_000n)
    const second = await callTool('paid_call', { ...call, max_usdc: '0.045' }, runtime)
    expect(second).toMatchObject({ ok: false, reason: 'session_spend_ceiling' })
    expect((await callTool('paid_call', { ...call, max_usdc: '0.04' }, runtime)).ok).toBe(true)
  })

  it('holds the maximum while calls run, so parallel calls cannot overspend together', async () => {
    let release = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const slow = async () => {
      await gate
      return successes().grantCall()
    }
    const { runtime } = testRuntime(labTools, { grantCall: slow })
    const first = callTool('paid_call', { ...call, max_usdc: '0.03' }, runtime)
    const second = await callTool('paid_call', { ...call, max_usdc: '0.03' }, runtime)
    release()
    expect(second).toMatchObject({ ok: false, reason: 'session_spend_ceiling' })
    expect((await first).ok).toBe(true)
  })

  it('refuses money-moving calls past the call ceiling', async () => {
    const { runtime } = testRuntime(labTools, successes(), { config: { sessionMaxCalls: 1 } })
    expect((await callTool('paid_call', { ...call, max_usdc: '0.01' }, runtime)).ok).toBe(true)
    const second = await callTool('paid_call', { ...call, max_usdc: '0.01' }, runtime)
    expect(second).toMatchObject({ ok: false, reason: 'session_call_ceiling' })
  })

  it('counts a call refused further down as a money-moving call', async () => {
    const { runtime } = testRuntime(labTools, failing('grantCall', 'signer_refused'), {
      config: { sessionMaxCalls: 1 },
    })
    expect(await callTool('paid_call', { ...call, max_usdc: '0.01' }, runtime)).toMatchObject({
      reason: 'signer_refused',
    })
    expect(await callTool('paid_call', { ...call, max_usdc: '0.01' }, runtime)).toMatchObject({
      reason: 'session_call_ceiling',
    })
  })

  it('does not count reading tools against the call ceiling', async () => {
    const { runtime } = testRuntime(labTools, successes(), { config: { sessionMaxCalls: 0 } })
    expect((await callTool('grant_status', { grant_id: GRANT_ID }, runtime)).ok).toBe(true)
  })

  it('counts the whole maximum as spent when money may have moved', async () => {
    const { runtime } = testRuntime(labTools, failing('grantCall', 'paid_but_no_answer', PAY_TX))
    await callTool('paid_call', { ...call, max_usdc: '0.02' }, runtime)
    expect(runtime.session.spent).toBe(20_000n)
    expect(runtime.session.held).toBe(0n)
  })

  it('releases the maximum when the payment certainly did not move', async () => {
    const { runtime } = testRuntime(labTools, failing('grantCall', 'payment_expired', PAY_TX))
    await callTool('paid_call', { ...call, max_usdc: '0.02' }, runtime)
    expect(runtime.session.spent).toBe(0n)
    expect(runtime.session.held).toBe(0n)
  })

  it('caps a gift without an amount at what the session has left', async () => {
    const fundGrant = vi.fn(successes().fundGrant)
    const { runtime } = testRuntime(donorTools, { fundGrant }, { config: { role: 'donor' } })
    runtime.session.spent = 42_000n
    await callTool('fund_grant', { grant_id: GRANT_ID }, runtime)
    expect(fundGrant).toHaveBeenCalledWith({ grantId: GRANT_ID, limit: 8_000n })
  })

  it('refuses a gift above what the session has left', async () => {
    const { runtime } = testRuntime(donorTools, successes(), { config: { role: 'donor' } })
    const result = await callTool(
      'fund_grant',
      { grant_id: GRANT_ID, amount_usdc: '0.06' },
      runtime,
    )
    expect(result).toMatchObject({ ok: false, reason: 'session_spend_ceiling' })
  })
})

describe('inputs', () => {
  it('refuses a malformed amount with input_invalid, before the ceilings', async () => {
    const { runtime, decisions } = testRuntime(labTools)
    const result = await callTool('paid_call', { ...call, max_usdc: 'ten' }, runtime)
    expect(result).toMatchObject({ ok: false, reason: 'input_invalid' })
    expect(runtime.session.calls).toBe(0)
    expect(decisions).toHaveLength(1)
  })

  it('refuses a missing field with input_invalid', async () => {
    const { runtime } = testRuntime(labTools)
    expect(await callTool('grant_status', {}, runtime)).toMatchObject({ reason: 'input_invalid' })
  })

  it('refuses another role’s tool with tool_not_in_role and logs it', async () => {
    const { runtime, decisions } = testRuntime(labTools)
    const result = await callTool('fund_grant', { grant_id: GRANT_ID }, runtime)
    expect(result).toMatchObject({ ok: false, reason: 'tool_not_in_role' })
    expect(decisions[0]).toMatchObject({ tool: 'fund_grant', reason: 'tool_not_in_role' })
  })
})

describe('the decision log', () => {
  it('writes one line per call with the time, tool, inputs, reason and transactions', async () => {
    const { runtime, decisions } = testRuntime(labTools)
    await callTool('paid_call', { ...call, max_usdc: '0.01' }, runtime)
    await callTool('grant_status', { grant_id: GRANT_ID }, runtime)
    expect(decisions).toEqual([
      {
        time: '2026-12-04T12:00:00.000Z',
        role: 'lab',
        tool: 'paid_call',
        inputs: {
          ...call,
          prompt: { chars: 10, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
          max_usdc: '0.01',
        },
        ok: true,
        reason: null,
        transactions: [PAY_TX],
      },
      expect.objectContaining({ tool: 'grant_status', ok: true, transactions: [] }),
    ])
  })

  it('never carries prompt text', async () => {
    const { runtime, decisions } = testRuntime(labTools)
    await callTool(
      'paid_call',
      { ...call, prompt: 'a secret research idea', max_usdc: '0.01' },
      runtime,
    )
    expect(JSON.stringify(decisions)).not.toContain('secret research idea')
  })

  it('removes a key from results and log lines even if an error names it', async () => {
    const leaking = {
      priceOf: async () => {
        throw new ToolsError('provider_error', `the provider echoed ${SECRET}`)
      },
    }
    const { runtime, decisions } = testRuntime(labTools, leaking)
    const args = { provider: `${SECRET}.eth`, model: 'stub-model' }
    const result = await callTool('quote_provider', args, runtime)
    expect(result).toMatchObject({ reason: 'provider_error' })
    expect(JSON.stringify(result)).not.toContain(SECRET)
    expect(JSON.stringify(decisions)).not.toContain(SECRET)
    expect(JSON.stringify(result)).toContain('[redacted]')
  })

  it('removes a DER private key that is not configured as a secret', async () => {
    const other = `3030020100300706052b8104000a04220420${'b'.repeat(64)}`
    const leaking = {
      grantStatus: async () => {
        throw new Error(`boom ${other}`)
      },
    }
    const { runtime } = testRuntime(labTools, leaking)
    const result = await callTool('grant_status', { grant_id: GRANT_ID }, runtime)
    expect(result).toMatchObject({ reason: 'unexpected_error' })
    expect(JSON.stringify(result)).not.toContain(other)
  })
})
