import { describe, expect, it } from 'vitest'
import { emptyForm, ROLES } from './roles'
import {
  isValidEmail,
  isValidEndpoint,
  isValidHederaAccount,
  isValidLabel,
  isValidWebsite,
  modelsProblem,
  splitModels,
  validateForm,
} from './validation'

const lab = {
  labName: 'Halvorsen Genomics Lab',
  website: 'https://halvorsen-lab.example.org',
  email: 'compute@halvorsen-lab.example.org',
  label: 'genomics-lab',
  agentAccount: '0.0.4823117',
  description: 'We study inherited kidney disease with variant effect prediction.',
}

const provider = {
  providerName: 'Node A Compute',
  website: 'https://node-a.example.org',
  email: 'ops@node-a.example.org',
  label: 'node-a',
  agentAccount: '0.0.4823300',
  endpoint: 'http://127.0.0.1:8083/v1',
  models: 'llama3.2:3b, qwen2.5:7b',
}

describe('application validation', () => {
  it('accepts labels of lowercase letters, digits and hyphens, 3 to 32 chars', () => {
    expect(isValidLabel('genomics-lab')).toBe(true)
    expect(isValidLabel('abc')).toBe(true)
    expect(isValidLabel('a'.repeat(32))).toBe(true)
    expect(isValidLabel('ab')).toBe(false)
    expect(isValidLabel('a'.repeat(33))).toBe(false)
    expect(isValidLabel('Genomics')).toBe(false)
    expect(isValidLabel('geno_lab')).toBe(false)
    expect(isValidLabel('-lab')).toBe(false)
    expect(isValidLabel('lab-')).toBe(false)
  })

  it('accepts Hedera account IDs in shard.realm.num form', () => {
    expect(isValidHederaAccount('0.0.4823117')).toBe(true)
    expect(isValidHederaAccount('0.0')).toBe(false)
    expect(isValidHederaAccount('0.0.48a')).toBe(false)
  })

  it('checks emails, websites and gateway endpoints', () => {
    expect(isValidEmail('a@b.org')).toBe(true)
    expect(isValidEmail('a@b')).toBe(false)
    expect(isValidWebsite('https://lab.example.org')).toBe(true)
    expect(isValidWebsite('ftp://lab.example.org')).toBe(false)
    expect(isValidWebsite('lab.example.org')).toBe(false)
    expect(isValidEndpoint('https://gw.example.org/v1')).toBe(true)
    expect(isValidEndpoint('http://localhost:8083')).toBe(true)
    expect(isValidEndpoint('ftp://gw.example.org')).toBe(false)
    expect(isValidEndpoint('https://gw.example.org/v1?key=1')).toBe(false)
  })

  it('reads comma-separated models', () => {
    expect(splitModels(' a, b ,,c ')).toEqual(['a', 'b', 'c'])
    expect(modelsProblem('llama3.2:3b, meta-llama/Llama-3.1-8B')).toBeNull()
    expect(modelsProblem(' , ')).toMatch(/at least one/)
    expect(modelsProblem('a, a')).toMatch(/once/)
    expect(modelsProblem('bad model')).toMatch(/not a model/)
  })

  it('returns no errors for valid forms and one per bad field', () => {
    expect(validateForm('lab', lab)).toEqual({})
    expect(validateForm('provider', provider)).toEqual({})
    expect(
      validateForm('donor', {
        donorName: 'Northwind',
        website: 'https://northwind.example.org',
        email: 'g@northwind.example.org',
        label: 'northwind',
        agentAccount: '0.0.4823200',
        note: '',
      }),
    ).toEqual({})
    const errors = validateForm('lab', { ...lab, label: 'X', agentAccount: '123', email: '' })
    expect(Object.keys(errors).sort()).toEqual(['agentAccount', 'email', 'label'])
    const p = validateForm('provider', { ...provider, endpoint: 'nope', models: '' })
    expect(Object.keys(p).sort()).toEqual(['endpoint', 'models'])
  })

  it('requires label and agent account in every role, plus endpoint and models for providers', () => {
    for (const spec of Object.values(ROLES)) {
      const errors = validateForm(spec.role, emptyForm(spec))
      expect(errors).toHaveProperty('label')
      expect(errors).toHaveProperty('agentAccount')
      for (const name of Object.keys(errors)) expect(spec.fields.map((f) => f.name)).toContain(name)
    }
    expect(validateForm('provider', emptyForm(ROLES.provider))).toHaveProperty('endpoint')
    expect(validateForm('provider', emptyForm(ROLES.provider))).toHaveProperty('models')
  })
})
