import { describe, expect, it } from 'vitest'
import { donor } from './api'
import { sampleDonor } from './fixtures'
import { draftFromMandate, mandateJson, validateDraft } from './mandate'

describe('donor schema', () => {
  it('accepts the sample donor with five checks per request', () => {
    const parsed = donor.parse(sampleDonor)
    for (const r of parsed.requests) expect(r.checks).toHaveLength(5)
  })

  const [first] = sampleDonor.requests
  if (!first) throw new Error('the sample donor has requests')
  const withChecks = (checks: typeof first.checks) => ({
    ...sampleDonor,
    requests: [{ ...first, checks }],
  })
  const rejects = (record: unknown, message: RegExp) => {
    const result = donor.safeParse(record)
    expect(result.success).toBe(false)
    expect(result.error?.issues.map((i) => i.message).join('\n')).toMatch(message)
  }

  it('rejects a request with no checks', () => {
    rejects(withChecks([]), /lab check is missing/)
  })

  it('rejects a request missing one of the five checks', () => {
    rejects(withChecks(first.checks.filter((c) => c.id !== 'budget')), /budget check is missing/)
  })

  it('rejects a request with a check recorded twice', () => {
    const [lab] = first.checks
    if (!lab) throw new Error('the sample request has checks')
    rejects(withChecks([...first.checks, lab]), /lab check is recorded 2 times/)
  })

  it('rejects a rejected swap decision marked as executed', () => {
    rejects(
      {
        ...sampleDonor,
        decisions: sampleDonor.decisions.map((d) => ({
          ...d,
          verdict: 'rejected',
          executed: true,
        })),
      },
      /rejected decision cannot have executed/,
    )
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
