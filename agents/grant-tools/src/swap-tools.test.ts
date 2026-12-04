import { ToolsError } from '@probono/tools'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { DECISION_ID, HBAR, SWAP_TX, successes, testRuntime, untouchable } from '../test/fakes.ts'
import type { Backend } from './backend.ts'
import { ConfigError, loadConfig, toolsEnv } from './config.ts'
import { donorTools } from './donor-tools.ts'
import { toolsByRole } from './server.ts'
import { SessionLimits } from './session.ts'
import { callTool, defineTool } from './tools.ts'

const approvedProposal = { action: 'full', amount_hbar: '2', reason: 'Fund the verified grant.' }
const oversized = { action: 'full', amount_hbar: '12', reason: 'Fund the whole verified gap.' }

function donor(backend: Partial<Backend> = successes(), options = {}) {
  return testRuntime(donorTools, backend, { config: { role: 'donor' }, ...options })
}

describe('the swap tools in the donor role', () => {
  it('quote_swap reads the inputs without moving anything', async () => {
    const { runtime } = donor()
    const result = await callTool('quote_swap', {}, runtime)
    expect(result).toMatchObject({
      ok: true,
      data: {
        hbarBalance: '20',
        usdcNeeded: '0.1',
        hbarForNeed: '2',
        quote: { hbarIn: '2', usdcOut: '0.09' },
        reference: { usdcOut: '0.093657' },
      },
    })
    expect(runtime.session.calls).toBe(0)
  })

  it('propose_swap publishes the decision and returns the verdict with the minimum', async () => {
    const { runtime } = donor()
    const result = await callTool('propose_swap', approvedProposal, runtime)
    expect(result).toMatchObject({
      ok: true,
      data: {
        decisionId: DECISION_ID,
        verdict: 'approved',
        minimumUsdc: '0.0891',
        failedRule: null,
      },
    })
    expect(result.transactions.map((entry) => entry.what)).toEqual(['treasury.decision message'])
  })

  it('execute_swap takes only the decision ID and counts the HBAR, not USDC', async () => {
    const executeSwap = vi.fn(successes().executeSwap)
    const { runtime, decisions } = donor({ executeSwap })
    const result = await callTool('execute_swap', { decision_id: DECISION_ID }, runtime)
    expect(result).toMatchObject({
      ok: true,
      data: { hbarSpent: '2', usdcReceived: '0.0895', minimumUsdc: '0.0891' },
    })
    expect(result.transactions.map((entry) => entry.id)).toContain(SWAP_TX)
    expect(executeSwap).toHaveBeenCalledWith(DECISION_ID, expect.any(Function))
    expect(runtime.session.swapped).toBe(2n * HBAR)
    expect(runtime.session.spent).toBe(0n)
    expect(decisions.map((entry) => entry.stage)).toEqual(['before', 'after'])
  })

  it('rejects any input beyond the decision ID', async () => {
    const { runtime } = donor(untouchable())
    const result = await callTool('execute_swap', { decision_id: 'Not An ID!' }, runtime)
    expect(result).toMatchObject({ ok: false, reason: 'input_invalid' })
  })
})

describe('the HBAR session ceiling', () => {
  it('refuses a swap larger than what the session has left, before signing', async () => {
    const signed = vi.fn()
    const executeSwap: Backend['executeSwap'] = async (decisionId, reserve) => {
      reserve(2n * HBAR)
      signed()
      return successes().executeSwap(decisionId, () => undefined)
    }
    const { runtime } = donor(
      { executeSwap },
      { config: { role: 'donor', sessionMaxTinybar: HBAR } },
    )
    const result = await callTool('execute_swap', { decision_id: DECISION_ID }, runtime)
    expect(result).toMatchObject({ ok: false, reason: 'session_hbar_ceiling' })
    expect(signed).not.toHaveBeenCalled()
    expect(runtime.session.swapped).toBe(0n)
    expect(runtime.session.heldTinybar).toBe(0n)
  })

  it('refuses every swap when the ceiling is zero, without calling the backend', async () => {
    const { runtime } = donor(untouchable(), { config: { role: 'donor', sessionMaxTinybar: 0n } })
    const result = await callTool('execute_swap', { decision_id: DECISION_ID }, runtime)
    expect(result).toMatchObject({ ok: false, reason: 'session_hbar_ceiling' })
  })

  it('counts an unconfirmed swap against the ceiling', async () => {
    const executeSwap: Backend['executeSwap'] = async () => {
      throw new ToolsError('swap_unconfirmed', 'not visible yet', {
        transactionId: SWAP_TX,
        amount: 2n * HBAR,
      })
    }
    const { runtime } = donor({ executeSwap })
    const result = await callTool('execute_swap', { decision_id: DECISION_ID }, runtime)
    expect(result).toMatchObject({ ok: false, reason: 'swap_unconfirmed' })
    expect(runtime.session.swapped).toBe(2n * HBAR)
  })

  it('counts nothing for a swap the ledger refused', async () => {
    const executeSwap: Backend['executeSwap'] = async () => {
      throw new ToolsError('swap_failed', 'refused', { transactionId: SWAP_TX })
    }
    const { runtime } = donor({ executeSwap })
    await callTool('execute_swap', { decision_id: DECISION_ID }, runtime)
    expect(runtime.session.swapped).toBe(0n)
  })
})

describe('the pause file and the swap tools', () => {
  it.each([
    ['propose_swap', approvedProposal],
    ['execute_swap', { decision_id: DECISION_ID }],
  ])('refuses %s while it exists', async (name, args) => {
    const { runtime, decisions } = donor(untouchable(), { paused: true })
    const result = await callTool(name, args, runtime)
    expect(result).toMatchObject({ ok: false, reason: 'agent_paused' })
    expect(decisions.map((entry) => entry.reason)).toEqual(['agent_paused'])
  })

  it('keeps quote_swap working', async () => {
    const { runtime } = donor(successes(), { paused: true })
    expect((await callTool('quote_swap', {}, runtime)).ok).toBe(true)
  })
})

describe('a rejected proposal', () => {
  it('is a normal result naming the rule, and ends swap proposals for the session', async () => {
    const proposeSwap = vi.fn(successes().proposeSwap)
    const { runtime } = donor({ proposeSwap })
    const rejected = await callTool('propose_swap', oversized, runtime)
    expect(rejected).toMatchObject({
      ok: true,
      data: { verdict: 'rejected', failedRule: 'max_deviation', minimumUsdc: null },
    })
    const again = await callTool('propose_swap', approvedProposal, runtime)
    expect(again).toMatchObject({ ok: false, reason: 'proposal_after_rejection' })
    expect(proposeSwap).toHaveBeenCalledTimes(1)
    const waiting = await callTool(
      'propose_swap',
      { action: 'wait', amount_hbar: '0', reason: 'The pool is too thin for the need.' },
      runtime,
    )
    expect(waiting.ok).toBe(true)
    expect(proposeSwap).toHaveBeenCalledTimes(2)
  })
})

describe('the ceiling asset of money-moving tools', () => {
  it('is declared on every money-moving tool of every role', () => {
    for (const tools of Object.values(toolsByRole)) {
      for (const tool of tools.filter((candidate) => candidate.kind === 'spend')) {
        expect(['usdc', 'hbar'], tool.name).toContain(tool.asset)
      }
    }
    const assets = Object.fromEntries(
      Object.values(toolsByRole)
        .flat()
        .filter((tool) => tool.kind === 'spend')
        .map((tool) => [tool.name, tool.asset]),
    )
    expect(assets).toEqual({
      paid_call: 'usdc',
      fund_grant: 'usdc',
      ask: 'usdc',
      execute_swap: 'hbar',
    })
  })

  it('cannot be left out when a money-moving tool is defined', () => {
    const spec = {
      name: 'spend_something',
      title: 'Spend',
      description: 'Spends.',
      kind: 'spend',
      input: z.object({}),
      run: async () => ({ data: {} }),
    }
    expect(() => defineTool(spec as unknown as Parameters<typeof defineTool>[0])).toThrow(/asset/)
  })
})

describe('the HBAR session settings', () => {
  const base = { AGENT_ROLE: 'donor', AGENT_DATA_DIR: '/tmp/probono-donor' }

  it('defaults to 10 HBAR, accepts 0 and refuses anything but an HBAR amount', () => {
    expect(loadConfig(base).sessionMaxTinybar).toBe(10n * HBAR)
    expect(loadConfig({ ...base, AGENT_SESSION_MAX_HBAR: '0' }).sessionMaxTinybar).toBe(0n)
    expect(loadConfig({ ...base, AGENT_SESSION_MAX_HBAR: '2.5' }).sessionMaxTinybar).toBe(
      250_000_000n,
    )
    for (const text of ['abc', '-1', '1.000000001']) {
      expect(() => loadConfig({ ...base, AGENT_SESSION_MAX_HBAR: text }), text).toThrow(ConfigError)
    }
  })

  it('keeps the swap record in the data folder unless it is set', () => {
    const config = loadConfig(base)
    expect(toolsEnv(base, config).PROBONO_SWAPS_PATH).toBe('/tmp/probono-donor/swaps.json')
    const set = { ...base, PROBONO_SWAPS_PATH: '/elsewhere/swaps.json' }
    expect(toolsEnv(set, loadConfig(set)).PROBONO_SWAPS_PATH).toBe('/elsewhere/swaps.json')
  })
})

describe('the HBAR and USDC tallies', () => {
  it('are held, settled and cancelled apart, and both appear in the snapshot', () => {
    const session = new SessionLimits(50_000n, 5, 3n * HBAR)
    const taken = session.begin(2n * HBAR, 'hbar')
    expect(taken.ok).toBe(true)
    expect(session.room('usdc')).toBe(50_000n)
    expect(session.room('hbar')).toBe(HBAR)
    if (taken.ok) session.cancel(taken.ticket)
    expect(session.room('hbar')).toBe(3n * HBAR)
    expect(session.calls).toBe(0)

    const swap = session.begin(undefined, 'hbar')
    if (swap.ok) session.settle(swap.ticket, 2n * HBAR)
    const gift = session.begin(10_000n, 'usdc')
    if (gift.ok) session.settle(gift.ticket, 10_000n)
    expect(session.snapshot()).toMatchObject({
      maxUsdc: '0.05',
      spentUsdc: '0.01',
      roomUsdc: '0.04',
      maxHbar: '3',
      swappedHbar: '2',
      roomHbar: '1',
      calls: 2,
    })
  })

  it('refuses an HBAR hold above the room with the HBAR ceiling, never the USDC one', () => {
    const session = new SessionLimits(50_000n, 5, HBAR)
    expect(session.begin(2n * HBAR, 'hbar')).toMatchObject({
      ok: false,
      reason: 'session_hbar_ceiling',
    })
    expect(session.begin(60_000n, 'usdc')).toMatchObject({
      ok: false,
      reason: 'session_spend_ceiling',
    })
  })
})
