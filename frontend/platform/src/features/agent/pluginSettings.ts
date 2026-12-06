import type { PlatformConfig } from '../../integrations/platform'

// The Probono Claude Code plugin's settings for one issued name. Only settings the plugin reads
// (agents/plugins/claude-code/README.md), only public values. The private key is entered by the
// person in `/plugin configure`; the platform never sees it. No signer token from 0.5.0 on.

export type AgentRole = 'lab' | 'donor'

export type PluginSettingsInput = {
  role: AgentRole
  /** The agent account the ENS name points to. */
  accountId: string
  ensName: string
  config: Pick<PlatformConfig, 'policySigner' | 'plugin'>
  /** Donor only: absolute paths of the two files on the agent's machine. */
  files?: { mandate: string; treasuryPolicy: string }
  /**
   * The agent was connected by pairing (/connect): its connection file holds the account, the
   * key, the name, the signer and the policy key, so the plugin needs only `role`.
   */
  paired?: boolean
}

export type PluginSettings = {
  commands: string[]
  settings: [key: string, value: string][]
  /** Extra lines the person must know before starting. */
  notes: string[]
  /** Why the block is not ready to use; empty when it is. */
  blockers: string[]
}

/** The plugin version from which opening a grant needs no signer token. */
export const TOKENLESS_VERSION = '0.5.0'

/** Numeric dot-separated comparison; a pre-release or junk part counts as 0. */
export function versionBelow(version: string, than: string): boolean {
  const parts = (v: string) =>
    v
      .split(/[.+-]/)
      .slice(0, 3)
      .map((p) => Number.parseInt(p, 10) || 0)
  const a = parts(version)
  const b = parts(than)
  for (let i = 0; i < 3; i++) {
    const x = a[i] ?? 0
    const y = b[i] ?? 0
    if (x !== y) return x < y
  }
  return false
}

export const MANDATE_FILE = 'mandate.json'
export const TREASURY_POLICY_FILE = 'treasury-policy.json'
/** Where the setup command saves them, as an example: it prints the real full paths. */
export const EXAMPLE_DIR = '/home/you/.probono'

export function pluginSettings(input: PluginSettingsInput): PluginSettings {
  const { config } = input
  const { marketplace, name, version } = config.plugin
  const commands = [`/plugin marketplace add ${marketplace}`, `/plugin install ${name}@${name}`]
  const settings: [string, string][] = input.paired
    ? [['role', input.role]]
    : [
        ['role', input.role],
        ['account_id', input.accountId],
        ['ens_name', input.ensName],
        ['policy_signer_url', config.policySigner.url],
        ['policy_key', config.policySigner.policyKey ?? ''],
        ['name_source', 'ens'],
        ['request_topic', ''],
        ['receipt_topic', ''],
      ]
  if (input.role === 'donor') {
    settings.push(
      ['donor_mandate', input.files?.mandate ?? `${EXAMPLE_DIR}/${MANDATE_FILE}`],
      ['treasury_policy', input.files?.treasuryPolicy ?? `${EXAMPLE_DIR}/${TREASURY_POLICY_FILE}`],
    )
  }

  const notes: string[] = []
  if (input.role === 'lab' && !input.paired && versionBelow(version, TOKENLESS_VERSION)) {
    notes.push(
      `Plugin ${version} still needs a signer token to open a grant with an agent. Ask the Probono team for one and enter it as policy_signer_token in /plugin configure.`,
    )
  }

  const blockers: string[] = []
  if (!config.policySigner.reachable)
    blockers.push('The policy signer is unavailable right now, so an agent cannot work yet.')
  if (!config.policySigner.policyKey)
    blockers.push('The platform does not have the policy signer’s public key yet.')

  return { commands, settings, notes, blockers }
}

/** The block as text: commands, then one `key=value` line per setting. */
export function settingsText(s: Pick<PluginSettings, 'commands' | 'settings'>): string {
  return `${[...s.commands, '', ...s.settings.map(([k, v]) => `${k}=${v}`)].join('\n')}\n`
}
