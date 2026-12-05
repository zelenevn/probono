import { describe, expect, it } from 'vitest'
import { failure } from '../test/support/world.ts'
import { ToolsError } from './errors.ts'
import { waitForFunding } from './grant-status.ts'
import type { GrantState, GrantView } from './signer-client.ts'

function viewIn(state: GrantState): GrantView {
  return {
    grantId: 'grant-0123456789abcdef',
    account: '0.0.9001',
    state,
    accepted: state === 'active' ? 20_000n : 0n,
    spent: 0n,
    terms: { budget: 20_000n, fundBy: 1_796_400_000, spendBy: 1_796_500_000 },
  }
}

function scripted(states: (GrantState | ToolsError)[]) {
  const clock = { t: 0, sleeps: [] as number[] }
  let reads = 0
  return {
    clock,
    reads: () => reads,
    deps: (timeoutMs: number) => ({
      timeoutMs,
      pollMs: 5_000,
      now: () => clock.t,
      sleep: async (ms: number) => {
        clock.sleeps.push(ms)
        clock.t += ms
      },
      grant: async () => {
        const next = states[Math.min(reads, states.length - 1)]
        reads += 1
        if (next instanceof ToolsError) throw next
        return viewIn(next as GrantState)
      },
    }),
  }
}

describe('waitForFunding', () => {
  it('returns as soon as the grant is active', async () => {
    const world = scripted(['open', 'open', 'active'])
    const wait = await waitForFunding('grant-0123456789abcdef', world.deps(60_000))
    expect(wait.settled).toBe(true)
    expect(wait.view.state).toBe('active')
    expect(wait.waitedMs).toBe(10_000)
    expect(world.reads()).toBe(3)
  })

  it('returns an expired grant as settled, so the caller can stop', async () => {
    const wait = await waitForFunding('grant-0123456789abcdef', scripted(['expired']).deps(60_000))
    expect(wait).toMatchObject({ settled: true, waitedMs: 0 })
  })

  it('gives up at the time limit with the last state, without sleeping past it', async () => {
    const world = scripted(['open'])
    const wait = await waitForFunding('grant-0123456789abcdef', world.deps(12_000))
    expect(wait).toMatchObject({ settled: false, waitedMs: 12_000 })
    expect(wait.view.state).toBe('open')
    expect(world.clock.sleeps).toEqual([5_000, 5_000, 2_000])
  })

  it('reads once and returns at once with a time limit of zero', async () => {
    const world = scripted(['awaiting_request'])
    const wait = await waitForFunding('grant-0123456789abcdef', world.deps(0))
    expect(wait).toMatchObject({ settled: false, waitedMs: 0 })
    expect(world.reads()).toBe(1)
  })

  it('keeps waiting through an unreachable signer', async () => {
    const down = new ToolsError('signer_unreachable', 'connection refused')
    const wait = await waitForFunding(
      'grant-0123456789abcdef',
      scripted([down, 'active']).deps(60_000),
    )
    expect(wait.view.state).toBe('active')
  })

  it('ends with the signer error when the signer stays unreachable to the end', async () => {
    const down = new ToolsError('signer_unreachable', 'connection refused')
    const error = await failure(
      waitForFunding('grant-0123456789abcdef', scripted([down]).deps(9_000)),
    )
    expect(error.reason).toBe('signer_unreachable')
  })

  it('stops at once on any other signer error', async () => {
    const wrong = new ToolsError('signer_error', 'HTTP 404 unknown_grant')
    const world = scripted([wrong])
    const error = await failure(waitForFunding('grant-0123456789abcdef', world.deps(60_000)))
    expect(error.reason).toBe('signer_error')
    expect(world.reads()).toBe(1)
  })

  it.each([-1, 1.5])('refuses a time limit of %s', async (timeoutMs) => {
    const error = await failure(
      waitForFunding('grant-0123456789abcdef', scripted(['open']).deps(timeoutMs)),
    )
    expect(error.reason).toBe('request_invalid')
  })
})
