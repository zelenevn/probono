import { describe, expect, it } from 'vitest'
import { donor } from './api'
import { sampleDonor } from './fixtures'
import { draftFromMandate, mandateJson, validateDraft } from './mandate'

describe('donor schema', () => {
  it('accepts the sample donor with five checks per request', () => {
    const parsed = donor.parse(sampleDonor)
    for (const r of parsed.requests) expect(r.checks).toHaveLength(5)
  })
})

describe('mandate draft', () => {
  const draft = draftFromMandate(donor.parse(sampleDonor).mandate)

  it('starts valid from the recorded mandate', () => {
    expect(draft.capPerGrant).toBe('150')
    expect(validateDraft(draft)).toEqual({})
  })

  it('rejects a cap above the total budget and a bad slippage', () => {
    const errors = validateDraft({ ...draft, capPerGrant: '2000', maxSlippageBps: '1.5' })
    expect(errors.capPerGrant).toMatch(/exceed/)
    expect(errors.maxSlippageBps).toBeDefined()
  })

  it('writes the policy limits into the JSON for the plugin', () => {
    const json = JSON.parse(mandateJson('a.donors.probono.eth', draft))
    expect(json.policy).toMatchObject({ maxSlippageBps: 100, maxSwapHbar: '1000' })
  })
})
