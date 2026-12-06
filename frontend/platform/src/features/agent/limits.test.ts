import { describe, expect, it } from 'vitest'
import {
  formatUsdc,
  perGrantFor,
  SLIDER_STEPS,
  setupCommand,
  sliderToUsdc,
  spreadOf,
  usdcToSlider,
} from './limits'
import { DEFAULT_DRAFT } from './mandateFileSet'

describe('the budget slider', () => {
  it('spans 0.01 to 1,000 USDC on a log scale', () => {
    expect(sliderToUsdc(0)).toBe('0.01')
    expect(sliderToUsdc(SLIDER_STEPS)).toBe('1000.00')
    expect(sliderToUsdc(SLIDER_STEPS * 0.4)).toBe('1.00')
    expect(sliderToUsdc(SLIDER_STEPS * 0.6)).toBe('10.00')
  })

  it('places typed amounts and pins those past either end', () => {
    expect(usdcToSlider('1.00')).toBe(400)
    expect(usdcToSlider('5000')).toBe(SLIDER_STEPS)
    expect(usdcToSlider('0.001')).toBe(0)
    expect(usdcToSlider('abc')).toBe(0)
  })
})

describe('the spread', () => {
  it('splits the total and rounds down to whole micro-USDC', () => {
    expect(perGrantFor('1.00', 'ten')).toBe('0.10')
    expect(perGrantFor('1.00', 'few')).toBe('0.33')
    expect(perGrantFor('0.10', 'many')).toBe('0.003333')
    expect(perGrantFor('300', 'many')).toBe('10.00')
    expect(perGrantFor('0.000001', 'many')).toBe('0.000001')
    expect(perGrantFor('x', 'ten')).toBeNull()
    expect(perGrantFor('0', 'ten')).toBeNull()
  })

  it('recognises a draft that matches a spread', () => {
    expect(spreadOf({ ...DEFAULT_DRAFT, totalBudgetUsdc: '3', maxPerGrantUsdc: '1.00' })).toBe(
      'few',
    )
    expect(spreadOf({ ...DEFAULT_DRAFT, totalBudgetUsdc: '3', maxPerGrantUsdc: '0.7' })).toBeNull()
  })

  it('formats micro-USDC with at least two decimals', () => {
    expect(formatUsdc(1_500_000)).toBe('1.50')
    expect(formatUsdc(1)).toBe('0.000001')
  })
})

describe('the setup command', () => {
  it('writes both files to ~/.probono and prints the settings', () => {
    const cmd = setupCommand(DEFAULT_DRAFT, 'posix')
    expect(cmd).toContain("cat > ~/.probono/mandate.json <<'EOF'")
    expect(cmd).toContain('"maxPerGrantUsdc": "0.05"')
    expect(cmd).toContain("cat > ~/.probono/treasury-policy.json <<'EOF'")
    expect(cmd).toContain('"verifiedGrantsOnly": true')
    expect(cmd).toContain('"$HOME/.probono/mandate.json"')
  })

  it('writes the files without a byte order mark in PowerShell', () => {
    const cmd = setupCommand(DEFAULT_DRAFT, 'powershell')
    expect(cmd).toContain('[IO.File]::WriteAllText("$d\\mandate.json", @\'')
    expect(cmd).toContain('"donor_mandate=$d\\mandate.json"')
    expect(cmd).not.toContain('Set-Content')
  })
  it('can install the plugin from GitHub with the three settings', () => {
    const install = { marketplace: 'zelenevn/probono', name: 'probono' }
    const sh = setupCommand(DEFAULT_DRAFT, 'posix', install)
    expect(sh).toContain('claude plugin marketplace add zelenevn/probono')
    expect(sh).toContain(
      'claude plugin install probono@probono --config role=donor --config "donor_mandate=$HOME/.probono/mandate.json" --config "treasury_policy=$HOME/.probono/treasury-policy.json" --config session_max_usdc=1.00 --config session_max_hbar=50',
    )
    expect(sh).not.toContain('printf')
    const ps = setupCommand(DEFAULT_DRAFT, 'powershell', install)
    expect(ps).toContain('--config "donor_mandate=$d\\mandate.json"')
  })
})
