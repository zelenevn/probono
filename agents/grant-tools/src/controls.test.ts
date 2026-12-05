import { createHash } from 'node:crypto'
import { type FundInput, ToolsError } from '@probono/tools'
import { describe, expect, it, vi } from 'vitest'
import {
  failing,
  GRANT_ID,
  grantCallResult,
  PAY_TX,
  SECRET,
  successes,
  testRuntime,
  untouchable,
} from '../test/fakes.ts'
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
    const { runtime, decisions } = testRuntime(labTools, untouchable(), { paused: true })
    const result = await callTool(name, args, runtime)
    expect(result).toMatchObject({ ok: false, reason: 'agent_paused' })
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
      return grantCallResult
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

  it('counts the amount of an unknown outcome, not the whole hold', async () => {
    const backend = failing('grantCall', 'paid_but_no_answer', PAY_TX, 10_000n)
    const { runtime } = testRuntime(labTools, backend)
    await callTool('paid_call', { ...call, max_usdc: '0.04' }, runtime)
    expect(runtime.session.spent).toBe(10_000n)
    expect(runtime.session.held).toBe(0n)
  })

  it.each(['payment_failed', 'payment_expired', 'payment_invalid'] as const)(
    'counts nothing for %s, where the payment certainly did not move',
    async (reason) => {
      const { runtime } = testRuntime(labTools, failing('grantCall', reason, PAY_TX, 10_000n))
      await callTool('paid_call', { ...call, max_usdc: '0.02' }, runtime)
      expect(runtime.session.spent).toBe(0n)
      expect(runtime.session.held).toBe(0n)
    },
  )

  it('counts nothing for a refusal before signing that names an earlier gift', async () => {
    const backend = failing('fundGrant', 'funding_pending', PAY_TX)
    const { runtime } = testRuntime(donorTools, backend, { config: { role: 'donor' } })
    const result = await callTool('fund_grant', { grant_id: GRANT_ID }, runtime)
    expect(result).toMatchObject({ reason: 'funding_pending' })
    expect(runtime.session.spent).toBe(0n)
    expect(runtime.session.room('usdc')).toBe(50_000n)
  })

  it('counts the gift of an unconfirmed transfer, not the whole session', async () => {
    const backend = failing('fundGrant', 'funding_unconfirmed', PAY_TX, 15_000n)
    const { runtime } = testRuntime(donorTools, backend, { config: { role: 'donor' } })
    await callTool('fund_grant', { grant_id: GRANT_ID }, runtime)
    expect(runtime.session.spent).toBe(15_000n)
    expect(runtime.session.held).toBe(0n)
  })

  it('counts what moved when the tool fails after the backend call succeeded', async () => {
    const grantCall = async () => {
      return Object.defineProperty({ ...grantCallResult }, 'resHash', {
        get: () => {
          throw new Error('broken result')
        },
      })
    }
    const { runtime } = testRuntime(labTools, { grantCall })
    const result = await callTool('paid_call', { ...call, max_usdc: '0.04' }, runtime)
    expect(result).toMatchObject({ ok: false, reason: 'unexpected_error' })
    expect(runtime.session.spent).toBe(10_000n)
    expect(runtime.session.held).toBe(0n)
  })

  it('settles a call whose actual amount is below its hold', async () => {
    const { runtime } = testRuntime(labTools)
    expect((await callTool('paid_call', { ...call, max_usdc: '0.04' }, runtime)).ok).toBe(true)
    expect(runtime.session.spent).toBe(10_000n)
    expect(runtime.session.held).toBe(0n)
    expect(runtime.session.room('usdc')).toBe(40_000n)
  })

  it('holds only what a gift without an amount will give', async () => {
    const held: bigint[] = []
    const fundGrant = vi.fn(async (input: FundInput) => {
      const funded = await successes().fundGrant(input)
      held.push(runtime.session.held)
      return funded
    })
    const { runtime } = testRuntime(donorTools, { fundGrant }, { config: { role: 'donor' } })
    await callTool('fund_grant', { grant_id: GRANT_ID }, runtime)
    expect(held).toEqual([15_000n])
    expect(fundGrant.mock.calls[0]?.[0]).toMatchObject({ grantId: GRANT_ID, limit: 50_000n })
    expect(runtime.session.spent).toBe(15_000n)
  })

  it('passes what the session has left as the limit of a gift without an amount', async () => {
    const fundGrant = vi.fn(successes().fundGrant)
    const { runtime } = testRuntime(
      donorTools,
      { fundGrant },
      {
        config: { role: 'donor', sessionMaxUnits: 8_000n },
      },
    )
    await callTool('fund_grant', { grant_id: GRANT_ID }, runtime)
    expect(fundGrant.mock.calls[0]?.[0]).toMatchObject({ grantId: GRANT_ID, limit: 8_000n })
    expect(runtime.session.spent).toBe(8_000n)
  })

  it('refuses a gift whose amount, once known, is above what the session has left', async () => {
    const fundGrant = async (input: FundInput): Promise<never> => {
      await input.reserve?.(60_000n)
      throw new Error('must not be reached')
    }
    const { runtime } = testRuntime(
      donorTools,
      { fundGrant },
      {
        config: { role: 'donor' },
      },
    )
    const result = await callTool('fund_grant', { grant_id: GRANT_ID }, runtime)
    expect(result).toMatchObject({ ok: false, reason: 'session_spend_ceiling' })
    expect(runtime.session.spent).toBe(0n)
    expect(runtime.session.held).toBe(0n)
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
  it('writes a line before and after a money-moving call, and one line for any other', async () => {
    const { runtime, decisions } = testRuntime(labTools)
    await callTool('paid_call', { ...call, max_usdc: '0.01' }, runtime)
    await callTool('grant_status', { grant_id: GRANT_ID }, runtime)
    const inputs = {
      ...call,
      prompt: { chars: 10, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
      max_usdc: '0.01',
    }
    expect(decisions).toEqual([
      {
        time: '2026-12-04T12:00:00.000Z',
        role: 'lab',
        tool: 'paid_call',
        stage: 'before',
        inputs,
        ok: null,
        reason: null,
        transactions: [],
      },
      {
        time: '2026-12-04T12:00:00.000Z',
        role: 'lab',
        tool: 'paid_call',
        stage: 'after',
        inputs,
        ok: true,
        reason: null,
        transactions: [PAY_TX],
      },
      expect.objectContaining({ tool: 'grant_status', stage: 'after', ok: true, transactions: [] }),
    ])
  })

  it('refuses a money-moving call with decision_log_failed when the line before cannot be written', async () => {
    const grantCall = vi.fn(successes().grantCall)
    const { runtime } = testRuntime(
      labTools,
      { grantCall },
      {
        logFails: (decision) => decision.stage === 'before',
      },
    )
    const result = await callTool('paid_call', { ...call, max_usdc: '0.01' }, runtime)
    expect(result).toMatchObject({ ok: false, reason: 'decision_log_failed' })
    expect(grantCall).not.toHaveBeenCalled()
    expect(runtime.session.calls).toBe(0)
    expect(runtime.session.held).toBe(0n)
  })

  it('says so when the line after cannot be written, and refuses later money-moving calls', async () => {
    const grantCall = vi.fn(successes().grantCall)
    let failNext = true
    const { runtime } = testRuntime(
      labTools,
      { grantCall },
      {
        logFails: (decision) => {
          if (decision.stage !== 'after' || !failNext) return false
          failNext = false
          return true
        },
      },
    )
    const first = await callTool('paid_call', { ...call, max_usdc: '0.01' }, runtime)
    expect(first).toMatchObject({ ok: true, transactions: [{ id: PAY_TX }] })
    expect(first.notice).toMatch(/decision log could not be written/)
    const second = await callTool('paid_call', { ...call, max_usdc: '0.01' }, runtime)
    expect(second).toMatchObject({ ok: false, reason: 'decision_log_failed' })
    expect(grantCall).toHaveBeenCalledTimes(1)
    expect((await callTool('grant_status', { grant_id: GRANT_ID }, runtime)).ok).toBe(true)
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

describe('publish_request', () => {
  it('turns the minutes into deadlines from now, and hashes the specification', async () => {
    const postRequest = vi.fn(successes().postRequest)
    const { runtime } = testRuntime(labTools, { postRequest })
    const now = Date.parse('2026-12-04T12:00:00.000Z') / 1000
    await callTool(
      'publish_request',
      {
        grant_id: GRANT_ID,
        title: 'Summaries',
        spec: 'Summarise three texts.',
        fund_within_minutes: 15,
        spend_within_minutes: 30,
        plan: [{ provider: 'node-1.probono.eth', model: 'stub-model', calls: 3 }],
      },
      runtime,
    )
    const sent = (postRequest.mock.calls[0] as unknown[] | undefined)?.[0] as Record<
      string,
      unknown
    >
    const hash = createHash('sha256').update('Summarise three texts.').digest('hex')
    expect(sent).toMatchObject({
      fundBy: now + 15 * 60,
      spendBy: now + 15 * 60 + 30 * 60,
      specHash: hash,
      specUri: `urn:sha256:${hash}`,
    })
  })
})

describe('publish_request with the platform API', () => {
  const input = {
    grant_id: GRANT_ID,
    title: 'Summaries',
    spec: 'Summarise three texts.',
    fund_within_minutes: 15,
    spend_within_minutes: 30,
    plan: [{ provider: 'node-1.probono.eth', model: 'stub-model', calls: 3 }],
  }
  const hash = createHash('sha256').update('Summarise three texts.').digest('hex')
  const platform = { platformUrl: 'https://platform.example' }

  it('uploads the specification and publishes the address and hash it got back', async () => {
    const postRequest = vi.fn(successes().postRequest)
    const upload = vi.fn(async (_kind: string, grantId: string, bytes: Uint8Array) => ({
      url: `https://platform.example/specs/${grantId}.md`,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      bytes: bytes.length,
    }))
    const { runtime } = testRuntime(labTools, { postRequest, upload }, { config: platform })
    const result = await callTool('publish_request', input, runtime)
    expect(result.ok).toBe(true)
    expect(upload.mock.calls[0]?.slice(0, 2)).toEqual(['spec', GRANT_ID])
    expect(Buffer.from(upload.mock.calls[0]?.[2] as Uint8Array).toString()).toBe(input.spec)
    expect(postRequest.mock.calls[0]?.[0]).toMatchObject({
      specUri: `https://platform.example/specs/${GRANT_ID}.md`,
      specHash: hash,
    })
  })

  it('posts nothing when the upload fails', async () => {
    const postRequest = vi.fn(successes().postRequest)
    const { runtime } = testRuntime(
      labTools,
      { ...failing('upload', 'platform_error'), postRequest },
      { config: platform },
    )
    const result = await callTool('publish_request', input, runtime)
    expect(result).toMatchObject({ ok: false, reason: 'platform_error' })
    expect(postRequest).not.toHaveBeenCalled()
  })

  it('does not upload without the platform API, as before', async () => {
    const upload = vi.fn(successes().upload)
    const { runtime } = testRuntime(labTools, { upload })
    expect((await callTool('publish_request', input, runtime)).ok).toBe(true)
    expect(upload).not.toHaveBeenCalled()
  })
})
