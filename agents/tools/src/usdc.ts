import { config } from '@probono/shared'

const usdcText = /^(0|[1-9][0-9]*)(\.[0-9]{1,6})?$/
const scale = 10n ** BigInt(config.usdc.decimals)

export function usdcUnits(text: string): bigint | null {
  if (!usdcText.test(text)) return null
  const [whole = '0', fraction = ''] = text.split('.')
  return BigInt(whole) * scale + BigInt(fraction.padEnd(config.usdc.decimals, '0'))
}

export function formatUsdc(units: bigint): string {
  const fraction = (units % scale).toString().padStart(config.usdc.decimals, '0').replace(/0+$/, '')
  const whole = (units / scale).toString()
  return fraction ? `${whole}.${fraction}` : whole
}
