export function smallest(first: bigint, ...others: bigint[]): bigint {
  let least = first
  for (const amount of others) {
    if (amount < least) least = amount
  }
  return least
}

export function largest(first: bigint, ...others: bigint[]): bigint {
  let most = first
  for (const amount of others) {
    if (amount > most) most = amount
  }
  return most
}

export function shortfall(target: bigint, held: bigint): bigint {
  return target > held ? target - held : 0n
}

export function distance(first: bigint, second: bigint): bigint {
  return first > second ? first - second : second - first
}
