export type Balances = { hbar: bigint; usdc: bigint }

export function spentBetween(before: Balances, after: Balances): Balances {
  return { hbar: before.hbar - after.hbar, usdc: before.usdc - after.usdc }
}
