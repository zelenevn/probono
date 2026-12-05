const USDC_DECIMALS = 6
const HBAR_DECIMALS = 8

function formatUnits(units: bigint, decimals: number): string {
  const sign = units < 0n ? '-' : ''
  const magnitude = units < 0n ? -units : units
  const scale = 10n ** BigInt(decimals)
  const whole = magnitude / scale
  const fraction = (magnitude % scale).toString().padStart(decimals, '0').replace(/0+$/, '')
  return `${sign}${whole}${fraction ? `.${fraction}` : ''}`
}

export function formatUsdc(units: bigint): string {
  return formatUnits(units, USDC_DECIMALS)
}

export function formatHbar(tinybars: bigint): string {
  return formatUnits(tinybars, HBAR_DECIMALS)
}

export function parseUsdcText(text: string): bigint {
  const match = /^([0-9]+)(?:\.([0-9]+))?$/.exec(text)
  const whole = match?.[1]
  const fraction = match?.[2] ?? ''
  if (whole === undefined || fraction.length > USDC_DECIMALS) {
    throw new Error(`${text} is not a USDC amount with at most ${USDC_DECIMALS} decimals`)
  }
  return BigInt(whole) * 10n ** BigInt(USDC_DECIMALS) + BigInt(fraction.padEnd(USDC_DECIMALS, '0'))
}
