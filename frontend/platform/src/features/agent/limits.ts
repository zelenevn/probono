import {
  type FilesDraft,
  fileText,
  mandateFile,
  treasuryPolicyFile,
  USDC_TEXT,
} from './mandateFileSet'
import { MANDATE_FILE, TREASURY_POLICY_FILE } from './pluginSettings'

// The simple limits form: one total budget and one choice of how widely to spread it. The other
// values follow from those two (or keep the plugin's defaults) and stay editable one by one.

/** The budget slider is logarithmic: 0.01 and 1,000 USDC are equally easy to reach. */
export const BUDGET_MIN = 0.01
export const BUDGET_MAX = 1_000
export const SLIDER_STEPS = 1_000

const DECADES = Math.log10(BUDGET_MAX / BUDGET_MIN)

/** A slider position (0..SLIDER_STEPS) as a USDC amount, rounded to two significant digits. */
export function sliderToUsdc(position: number): string {
  const p = Math.min(Math.max(position, 0), SLIDER_STEPS)
  const raw = BUDGET_MIN * 10 ** ((DECADES * p) / SLIDER_STEPS)
  const digits = Math.floor(Math.log10(raw)) - 1
  const rounded = Math.round(raw / 10 ** digits) * 10 ** digits
  return formatUsdc(Math.round(rounded * 1e6))
}

/** Where a typed amount sits on the slider; amounts past either end pin to that end. */
export function usdcToSlider(text: string): number {
  const value = Number(text)
  if (!USDC_TEXT.test(text.trim()) || !(value > 0)) return 0
  const p = (Math.log10(value / BUDGET_MIN) / DECADES) * SLIDER_STEPS
  return Math.round(Math.min(Math.max(p, 0), SLIDER_STEPS))
}

/** Micro-USDC as text: at least two decimals, no trailing zeros past them. */
export function formatUsdc(micro: number): string {
  const whole = Math.floor(micro / 1e6)
  const fraction = String(micro % 1e6)
    .padStart(6, '0')
    .replace(/0+$/, '')
    .padEnd(2, '0')
  return `${whole}.${fraction}`
}

export type Spread = 'few' | 'ten' | 'many'

export const SPREADS: { value: Spread; label: string; grants: number }[] = [
  { value: 'few', label: 'A few grants', grants: 3 },
  { value: 'ten', label: 'About ten', grants: 10 },
  { value: 'many', label: 'Many grants', grants: 30 },
]

/** The cap for one grant: the total split across the spread, rounded down to whole cents (to
 * micro-USDC below a cent), at least 0.000001. */
export function perGrantFor(total: string, spread: Spread): string | null {
  if (!USDC_TEXT.test(total.trim())) return null
  const [whole = '0', fraction = ''] = total.trim().split('.')
  const micro = Number(whole) * 1e6 + Number(fraction.padEnd(6, '0'))
  if (!(micro > 0)) return null
  const grants = SPREADS.find((s) => s.value === spread)?.grants ?? 10
  const share = Math.floor(micro / grants)
  // Whole cents when there is at least a cent to give; finer only for tiny budgets.
  return formatUsdc(share >= 10_000 ? Math.floor(share / 10_000) * 10_000 : Math.max(1, share))
}

/** The spread a draft matches, if its cap for one grant is exactly what that spread gives. */
export function spreadOf(draft: FilesDraft): Spread | null {
  for (const s of SPREADS)
    if (perGrantFor(draft.totalBudgetUsdc, s.value) === draft.maxPerGrantUsdc.trim()) return s.value
  return null
}

export type Shell = 'posix' | 'powershell'

export const LIMITS_DIR = '.probono'

/** Install the plugin from its GitHub marketplace in the same command, with its settings. */
export type PluginInstall = { marketplace: string; name: string }

/**
 * One command that writes both files to ~/.probono. With `install`, it then adds the plugin's
 * GitHub marketplace and installs the plugin with the three donor settings (`claude plugin`
 * in a terminal: Claude Desktop opens its plugin screen for `/plugin` instead). Without it, it
 * prints the settings. Paths are full: the plugin opens them as given and does not expand `~`.
 * Call on a valid draft.
 */
export function setupCommand(draft: FilesDraft, shell: Shell, install?: PluginInstall): string {
  const mandate = fileText(mandateFile(draft)).trimEnd()
  const policy = fileText(treasuryPolicyFile(draft)).trimEnd()
  const sep = shell === 'posix' ? '/' : '\\'
  const dir = shell === 'posix' ? `$HOME/${LIMITS_DIR}` : '$d'
  const mandatePath = `${dir}${sep}${MANDATE_FILE}`
  const policyPath = `${dir}${sep}${TREASURY_POLICY_FILE}`
  // The plugin also caps each session (0.1 USDC and 10 HBAR by default), which would stop the
  // first gift above a dime: raise both to the limits set here.
  const usdc = draft.totalBudgetUsdc.trim()
  const hbar = draft.maxDailyHbar.trim()
  const tail = install
    ? [
        `claude plugin marketplace add ${install.marketplace}`,
        `claude plugin install ${install.name}@${install.name} --config role=donor --config "donor_mandate=${mandatePath}" --config "treasury_policy=${policyPath}" --config session_max_usdc=${usdc} --config session_max_hbar=${hbar}`,
      ]
    : shell === 'posix'
      ? [
          `printf 'role=donor\\ndonor_mandate=%s\\ntreasury_policy=%s\\nsession_max_usdc=${usdc}\\nsession_max_hbar=${hbar}\\n' "${mandatePath}" "${policyPath}"`,
        ]
      : [
          `"role=donor"; "donor_mandate=${mandatePath}"; "treasury_policy=${policyPath}"; "session_max_usdc=${usdc}"; "session_max_hbar=${hbar}"`,
        ]
  if (shell === 'posix') {
    return [
      `mkdir -p ~/${LIMITS_DIR}`,
      `cat > ~/${LIMITS_DIR}/${MANDATE_FILE} <<'EOF'`,
      mandate,
      'EOF',
      `cat > ~/${LIMITS_DIR}/${TREASURY_POLICY_FILE} <<'EOF'`,
      policy,
      'EOF',
      ...tail,
      '',
    ].join('\n')
  }
  // WriteAllText writes UTF-8 without a byte order mark, which JSON.parse would refuse.
  return [
    `$d = "$HOME\\${LIMITS_DIR}"; New-Item -ItemType Directory -Force $d | Out-Null`,
    `[IO.File]::WriteAllText("$d\\${MANDATE_FILE}", @'`,
    mandate,
    `'@)`,
    `[IO.File]::WriteAllText("$d\\${TREASURY_POLICY_FILE}", @'`,
    policy,
    `'@)`,
    ...tail,
    '',
  ].join('\n')
}
