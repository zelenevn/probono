import { describe, expect, it } from 'vitest'
import { sampleDecisions } from '../decisions/fixtures'
import { sampleGrants } from '../grants/fixtures'
import { sampleDonor } from './fixtures'

// Donor and decision samples link to grant pages; each link must open the same grant.
describe('sample grant references', () => {
  const byId = new Map(sampleGrants.map((g) => [g.id, g]))

  it.each(sampleDonor.requests.map((r) => [r.grantId, r] as const))(
    'donor request for grant %s matches the sample grant',
    (id, r) => {
      const g = byId.get(id)
      expect(g, `grant ${id} is not in sampleGrants`).toBeDefined()
      expect(r.title).toBe(g?.title)
      expect(r.lab).toEqual(g?.lab)
    },
  )

  it.each(sampleDecisions.map((d) => [d.decisionId, d.grantId] as const))(
    'decision %s references a sample grant',
    (_, id) => {
      if (id === null || id === undefined) return
      expect(byId.has(id), `grant ${id} is not in sampleGrants`).toBe(true)
    },
  )

  it('links each donor request to the decision that names the same grant', () => {
    for (const r of sampleDonor.requests) {
      if (!r.decisionId) continue
      const d = sampleDecisions.find((x) => x.decisionId === r.decisionId)
      expect(d?.grantId).toBe(r.grantId)
    }
  })
})
