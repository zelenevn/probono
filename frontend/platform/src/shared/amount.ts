import { formatUnits } from 'viem'

/** An amount as the indexer sends it: integer string in the asset's smallest unit. */
export type Amount = { value: bigint; decimals: number; symbol: string }

const INTEGER = /^\d+$/

export function parseAmount(raw: string): bigint {
  if (!INTEGER.test(raw)) throw new Error(`Invalid amount: ${raw}`)
  return BigInt(raw)
}

/**
 * Design-system money: thousands grouped, at least two decimals, never rounded and never
 * through floating point. 4200000 with 6 decimals → "4.20"; 35000 → "0.035".
 */
export function formatMoney({
  value,
  decimals,
}: Pick<Amount, 'value' | 'decimals'> & Partial<Amount>): string {
  const [int = '0', frac = ''] = formatUnits(value, decimals).split('.')
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return `${grouped}.${frac.padEnd(2, '0')}`
}

/** "425.20 USDC". */
export const formatAmount = (amount: Amount): string => `${formatMoney(amount)} ${amount.symbol}`
