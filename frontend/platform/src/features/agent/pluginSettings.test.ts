import { describe, expect, it } from 'vitest'
import type { PlatformConfig } from '../../integrations/platform'
import { pluginSettings, settingsText, versionBelow } from './pluginSettings'

const sampleConfig: Pick<PlatformConfig, 'policySigner' | 'plugin'> = {
  policySigner: { url: 'http://localhost:8081', policyKey: 'ab'.repeat(32), reachable: true },
  plugin: { marketplace: 'zelenevn/probono', name: 'probono', version: '0.5.0' },
}

// Every setting the plugin reads (agents/plugins/claude-code/README.md).
const PLUGIN_SETTINGS = [
  'role',
  'account_id',
  'private_key',
  'ens_name',
  'policy_signer_url',
  'policy_signer_token',
  'policy_key',
  'name_source',
  'sepolia_rpc_url',
  'name_directory',
  'donor_mandate',
  'treasury_policy',
  'request_topic',
  'receipt_topic',
  'session_max_usdc',
  'session_max_hbar',
  'session_max_calls',
  'wait_max_seconds',
]

const lab = {
  role: 'lab' as const,
  accountId: '0.0.4823117',
  ensName: 'genomics-lab.labs.probono.eth',
  config: sampleConfig,
}

describe('plugin settings', () => {
  it('comes down to role (and the donor files) for an agent connected by pairing', () => {
    expect(pluginSettings({ ...lab, paired: true }).settings).toEqual([['role', 'lab']])
    const donor = pluginSettings({
      ...lab,
      role: 'donor',
      paired: true,
      files: { mandate: '/a/mandate.json', treasuryPolicy: '/a/treasury-policy.json' },
    })
    expect(donor.settings.map(([key]) => key)).toEqual(['role', 'donor_mandate', 'treasury_policy'])
    const old = { ...sampleConfig, plugin: { ...sampleConfig.plugin, version: '0.4.1' } }
    expect(pluginSettings({ ...lab, config: old, paired: true }).notes).toEqual([])
  })

  it('installs from the marketplace in /config', () => {
    expect(pluginSettings(lab).commands).toEqual([
      '/plugin marketplace add zelenevn/probono',
      '/plugin install probono@probono',
    ])
  })

  it('lists only settings the plugin reads, never a key or token', () => {
    const block = pluginSettings(lab)
    expect(Object.fromEntries(block.settings)).toEqual({
      role: 'lab',
      account_id: '0.0.4823117',
      ens_name: 'genomics-lab.labs.probono.eth',
      policy_signer_url: 'http://localhost:8081',
      policy_key: sampleConfig.policySigner.policyKey,
      name_source: 'ens',
      request_topic: '',
      receipt_topic: '',
    })
    for (const [key] of block.settings) expect(PLUGIN_SETTINGS).toContain(key)
    const text = settingsText(block)
    expect(text).not.toMatch(/private_key|policy_signer_token|AGENT_|INDEXER/)
    expect(text).toContain('name_source=ens\n')
    expect(block.blockers).toEqual([])
    expect(block.notes).toEqual([])
  })

  it('gives a donor the paths of its two files', () => {
    const block = pluginSettings({
      ...lab,
      role: 'donor',
      files: { mandate: '/home/me/mandate.json', treasuryPolicy: '/home/me/treasury-policy.json' },
    })
    expect(Object.fromEntries(block.settings)).toMatchObject({
      role: 'donor',
      donor_mandate: '/home/me/mandate.json',
      treasury_policy: '/home/me/treasury-policy.json',
    })
  })

  it('warns about the signer token below plugin 0.5.0', () => {
    const old = { ...sampleConfig, plugin: { ...sampleConfig.plugin, version: '0.4.1' } }
    expect(pluginSettings({ ...lab, config: old }).notes[0]).toMatch(/token/)
    expect(versionBelow('0.4.9', '0.5.0')).toBe(true)
    expect(versionBelow('0.5.0', '0.5.0')).toBe(false)
    expect(versionBelow('0.10.0', '0.5.0')).toBe(false)
    expect(versionBelow('1.0.0-rc.1', '0.5.0')).toBe(false)
  })

  it('is not ready while the policy signer is unreachable', () => {
    const down = {
      ...sampleConfig,
      policySigner: { ...sampleConfig.policySigner, reachable: false },
    }
    expect(pluginSettings({ ...lab, config: down }).blockers[0]).toMatch(/unavailable/)
  })
})
