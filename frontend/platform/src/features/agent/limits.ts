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

/** The cap for one grant: the total split across the spread, rounded down, at least 0.000001. */
export function perGrantFor(total: string, spread: Spread): string | null {
  if (!USDC_TEXT.test(total.trim())) return null
  const [whole = '0', fraction = ''] = total.trim().split('.')
  const micro = Number(whole) * 1e6 + Number(fraction.padEnd(6, '0'))
  if (!(micro > 0)) return null
  const grants = SPREADS.find((s) => s.value === spread)?.grants ?? 10
  return formatUsdc(Math.max(1, Math.floor(micro / grants)))
}

/** The spread a draft matches, if its cap for one grant is exactly what that spread gives. */
export function spreadOf(draft: FilesDraft): Spread | null {
  for (const s of SPREADS)
    if (perGrantFor(draft.totalBudgetUsdc, s.value) === draft.maxPerGrantUsdc.trim()) return s.value
  return null
}

export type Shell = 'posix' | 'powershell'

export const LIMITS_DIR = '.probono'

/**
 * One command that writes both files to ~/.probono and prints the three plugin settings with
 * the full paths (the plugin opens the paths as given, so `~` is not expanded for it).
 * Call on a valid draft.
 */
export function setupCommand(draft: FilesDraft, shell: Shell): string {
  const mandate = fileText(mandateFile(draft)).trimEnd()
  const policy = fileText(treasuryPolicyFile(draft)).trimEnd()
  if (shell === 'posix') {
    return [
      `mkdir -p ~/${LIMITS_DIR}`,
      `cat > ~/${LIMITS_DIR}/${MANDATE_FILE} <<'EOF'`,
      mandate,
      'EOF',
      `cat > ~/${LIMITS_DIR}/${TREASURY_POLICY_FILE} <<'EOF'`,
      policy,
      'EOF',
      `printf 'role=donor\\ndonor_mandate=%s\\ntreasury_policy=%s\\n' "$HOME/${LIMITS_DIR}/${MANDATE_FILE}" "$HOME/${LIMITS_DIR}/${TREASURY_POLICY_FILE}"`,
      '',
    ].join('\n')
  }
  // WriteAllText writes UTF-8 without a byte order mark, which JSON.parse would refuse.
  const dir = `$HOME\\${LIMITS_DIR}`
  return [
    `$d = "${dir}"; New-Item -ItemType Directory -Force $d | Out-Null`,
    `[IO.File]::WriteAllText("$d\\${MANDATE_FILE}", @'`,
    mandate,
    `'@)`,
    `[IO.File]::WriteAllText("$d\\${TREASURY_POLICY_FILE}", @'`,
    policy,
    `'@)`,
    `"role=donor"; "donor_mandate=$d\\${MANDATE_FILE}"; "treasury_policy=$d\\${TREASURY_POLICY_FILE}"`,
    '',
  ].join('\n')
}
