import { describe, expect, it } from 'vitest'
import { Blocked, runSteps } from './steps.ts'

describe('runSteps', () => {
  it('runs every step in order and records what each one returned', async () => {
    const order: number[] = []
    const report = await runSteps([
      {
        number: 1,
        title: 'one',
        run: async () => {
          order.push(1)
          return { tx: 'a' }
        },
      },
      {
        number: 2,
        title: 'two',
        run: async () => {
          order.push(2)
          return { tx: 'b' }
        },
      },
    ])
    expect(order).toEqual([1, 2])
    expect(report.map((step) => step.status)).toEqual(['passed', 'passed'])
    expect(report[1]?.evidence).toEqual({ tx: 'b' })
  })

  it('stops at the first failure, says which step it was and runs nothing after it', async () => {
    let ranThird = false
    const report = await runSteps([
      { number: 1, title: 'one', run: async () => ({}) },
      {
        number: 2,
        title: 'two',
        run: async () => {
          throw new Error('signer shows open, not active')
        },
      },
      {
        number: 3,
        title: 'three',
        run: async () => {
          ranThird = true
          return {}
        },
      },
    ])
    expect(ranThird).toBe(false)
    expect(report.map((step) => step.status)).toEqual(['passed', 'failed', 'not_run'])
    expect(report[1]?.detail).toBe('signer shows open, not active')
  })

  it('records a blocked step with its reason and goes on with the next', async () => {
    const report = await runSteps([
      {
        number: 1,
        title: 'one',
        run: async () => {
          throw new Blocked('the indexer watches one account', { lab: 'matched' })
        },
      },
      { number: 2, title: 'two', run: async () => ({}) },
    ])
    expect(report.map((step) => step.status)).toEqual(['blocked', 'passed'])
    expect(report[0]).toMatchObject({
      detail: 'the indexer watches one account',
      evidence: { lab: 'matched' },
    })
  })

  it('keeps the evidence a failing step gathered before it failed', async () => {
    const report = await runSteps([
      {
        number: 1,
        title: 'one',
        run: async (evidence) => {
          evidence.transaction = '0.0.1-1-1'
          throw new Error('no receipt')
        },
      },
    ])
    expect(report[0]?.evidence).toEqual({ transaction: '0.0.1-1-1' })
  })
})
