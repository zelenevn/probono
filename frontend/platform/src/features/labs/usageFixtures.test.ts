import { describe, expect, it } from 'vitest'
import { sampleGrants } from '../grants/fixtures'
import { sampleLabUsage } from './usageFixtures'

describe('lab usage fixtures', () => {
  it('reference only sample grants with the same title and lab', () => {
    expect(sampleLabUsage.grants.length).toBeGreaterThan(0)
    for (const grant of sampleLabUsage.grants) {
      const source = sampleGrants.find((g) => g.id === grant.id)
      expect(source, `grant ${grant.id}`).toBeDefined()
      expect(source?.title).toBe(grant.title)
      expect(source?.lab.ensName).toBe(sampleLabUsage.lab.ensName)
      expect(source?.lab.account).toBe(sampleLabUsage.lab.account)
    }
  })

  it('list every sample grant of the lab', () => {
    const ids = sampleGrants
      .filter((g) => g.lab.ensName === sampleLabUsage.lab.ensName)
      .map((g) => g.id)
    expect(sampleLabUsage.grants.map((g) => g.id)).toEqual(ids)
  })

  it('split spending across providers to the lab total', () => {
    const calls = sampleLabUsage.calls.reduce((t, c) => t + BigInt(c.spent.value), 0n)
    expect(calls.toString()).toBe(sampleLabUsage.totals.spent.value)
  })
})
