import { describe, expect, it } from 'vitest'
import {
  type ApplicationForm,
  isValidEmail,
  isValidHederaAccount,
  isValidLabel,
  isValidWebsite,
  labEnsName,
  splitAmount,
  validateApplication,
} from './validation'

const valid: ApplicationForm = {
  labName: 'Halvorsen Genomics Lab',
  website: 'https://halvorsen-lab.example.org',
  email: 'compute@halvorsen-lab.example.org',
  label: 'genomics-lab',
  agentAccount: '0.0.4823117',
  description: 'We study inherited kidney disease with variant effect prediction.',
}

describe('lab application validation', () => {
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
    expect(isValidHederaAccount('0x123')).toBe(false)
  })

  it('checks emails and websites', () => {
    expect(isValidEmail('a@b.org')).toBe(true)
    expect(isValidEmail('a@b')).toBe(false)
    expect(isValidEmail('a b@c.org')).toBe(false)
    expect(isValidWebsite('https://lab.example.org')).toBe(true)
    expect(isValidWebsite('ftp://lab.example.org')).toBe(false)
    expect(isValidWebsite('lab.example.org')).toBe(false)
  })

  it('returns no errors for a valid form and one per bad field', () => {
    expect(validateApplication(valid)).toEqual({})
    const errors = validateApplication({ ...valid, label: 'X', agentAccount: '123', email: '' })
    expect(Object.keys(errors).sort()).toEqual(['agentAccount', 'email', 'label'])
  })

  it('builds the ENS name under labs.probono.eth', () => {
    expect(labEnsName('genomics-lab')).toBe('genomics-lab.labs.probono.eth')
  })
})

describe('splitAmount', () => {
  it('pads to two decimals and groups thousands', () => {
    expect(splitAmount('612.4 USDC')).toEqual({ value: '612.40', symbol: 'USDC' })
    expect(splitAmount('0 USDC')).toEqual({ value: '0.00', symbol: 'USDC' })
    expect(splitAmount('1234.567 USDC')).toEqual({ value: '1,234.567', symbol: 'USDC' })
  })
})

describe('plugin settings', () => {
  it('contains only non-secret values', async () => {
    const { pluginEnvLines, envText } = await import('./format')
    const text = envText(
      pluginEnvLines(
        { ensName: 'genomics-lab.labs.probono.eth', agentAccount: '0.0.4823117' },
        {
          hederaNetwork: 'testnet',
          requestFeedTopicId: '0.0.1',
          receiptLogTopicId: '0.0.2',
          ensParentName: 'probono.eth',
        },
        'https://indexer.example',
      ),
    )
    expect(text).toContain('AGENT_ROLE=lab\n')
    expect(text).toContain('AGENT_ENS_NAME=genomics-lab.labs.probono.eth\n')
    expect(text).toContain('INDEXER_URL=https://indexer.example\n')
    expect(text).not.toMatch(/PRIVATE|SECRET|KEY=/i)
  })
})
