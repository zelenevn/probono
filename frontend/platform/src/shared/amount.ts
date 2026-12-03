import { formatUnits } from 'viem'

/** An amount as the indexer sends it: integer string in the asset's smallest unit. */
export type Amount = { value: bigint; decimals: number; symbol: string }

const INTEGER = /^\d+$/

export function parseAmount(raw: string): bigint {
  if (!INTEGER.test(raw)) throw new Error(`Invalid amount: ${raw}`)
  return BigInt(raw)
}

/** 12345678 with 6 decimals → "12.345678 USDC". Never goes through floating point. */
export function formatAmount({ value, decimals, symbol }: Amount): string {
  return `${formatUnits(value, decimals)} ${symbol}`
}
