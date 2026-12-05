import { describe, expect, it } from 'vitest'
import { type DonorApplicationForm, isValidHbar, validateDonorApplication } from './application'

const valid: DonorApplicationForm = {
  donorName: 'Northwind Science Fund',
  website: 'https://northwind.example.org',
  email: 'grants@northwind.example.org',
  label: 'northwind',
  agentAccount: '0.0.4823200',
  researchFields: 'genomics, rare disease',
  budgetHbar: '2500',
  note: '',
}

describe('validateDonorApplication', () => {
  it('accepts a complete form with an empty note', () => {
    expect(validateDonorApplication(valid)).toEqual({})
  })

  it('flags each invalid field', () => {
    const errors = validateDonorApplication({
      donorName: 'x',
      website: 'northwind.org',
      email: 'grants',
      label: '-bad',
      agentAccount: '4823200',
      researchFields: '',
      budgetHbar: '0',
      note: 'x'.repeat(281),
    })
    expect(Object.keys(errors).sort()).toEqual(
      [
        'agentAccount',
        'budgetHbar',
        'donorName',
        'email',
        'label',
        'note',
        'researchFields',
        'website',
      ].sort(),
    )
  })
})

describe('isValidHbar', () => {
  it('takes positive amounts with up to 8 decimals', () => {
    for (const ok of ['1', '2500', '12.5', '0.00000001']) expect(isValidHbar(ok)).toBe(true)
    for (const bad of ['0', '0.0', '-1', '1e3', '1,000', '01', '1.123456789', ''])
      expect(isValidHbar(bad)).toBe(false)
  })
})
