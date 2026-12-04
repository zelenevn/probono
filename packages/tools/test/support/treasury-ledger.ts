import type { TreasuryLedger } from '../../src/treasury.ts'
import { TINYBAR_PER_HBAR } from '../../src/treasury-policy.ts'

export const HBAR = TINYBAR_PER_HBAR
export const MICRO_USDC_PER_HBAR = 45_000n

export function fakeLedger(overrides: Partial<TreasuryLedger> = {}): TreasuryLedger {
  return {
    quoteUsdcOut: async (tinybar) => (tinybar * MICRO_USDC_PER_HBAR) / HBAR,
    quoteHbarIn: async (usdc) => (usdc * HBAR) / MICRO_USDC_PER_HBAR + 1n,
    exchangeRate: async () => ({ centEquivalent: 140_486, hbarEquivalent: 30_000 }),
    account: async () => ({
      tinybar: 20n * HBAR,
      evmAddress: '0x0000000000000000000000000000000000001f48',
    }),
    usdcBalance: async () => 0n,
    swappedSince: async () => 0n,
    lookupSwap: async () => ({ found: false }),
    ...overrides,
  }
}
