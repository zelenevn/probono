import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { formatUsdc } from './usdc.ts'

const grantKeyFile = /^grant-[0-9a-f]+\.json$/
const accountIdPattern = /^0\.0\.[1-9][0-9]*$/

export function receiptsGuard(args: {
  unposted: number | null
  force: boolean
  volume: string
}): void {
  if (args.unposted !== null && args.unposted > 0 && !args.force) {
    throw new Error(
      `${args.unposted} receipt(s) are still waiting in the gateway's outbox (${args.volume}). Start the stack, let the gateway post them, then run teardown again, or pass --force to drop them`,
    )
  }
}

export type GrantKey = { grantId: string; accountId: string }

export async function readGrantKeys(
  dir: string,
): Promise<{ grants: GrantKey[]; problems: string[] }> {
  let names: string[]
  try {
    names = await readdir(dir)
  } catch {
    return { grants: [], problems: [] }
  }
  const grants: GrantKey[] = []
  const problems: string[] = []
  for (const name of names.filter((entry) => grantKeyFile.test(entry)).sort()) {
    try {
      const entry: unknown = JSON.parse(await readFile(join(dir, name), 'utf8'))
      const { grantId, accountId } = (entry ?? {}) as Record<string, unknown>
      if (
        typeof grantId !== 'string' ||
        typeof accountId !== 'string' ||
        !accountIdPattern.test(accountId)
      ) {
        problems.push(`${name} names no grant ID and account ID`)
        continue
      }
      grants.push({ grantId, accountId })
    } catch {
      problems.push(`${name} could not be read as JSON`)
    }
  }
  return { grants, problems }
}

export async function settledBalance(
  read: () => Promise<bigint>,
  options: { maxReads: number; wait: () => Promise<void> },
): Promise<bigint> {
  let previous = await read()
  for (let count = 1; count < options.maxReads; count += 1) {
    await options.wait()
    const current = await read()
    if (current === previous) return current
    previous = current
  }
  throw new Error(`the Mirror Node's balance reads did not agree after ${options.maxReads} reads`)
}

export type Leftover = { label: string; usdc: bigint; deleted: boolean; mustBeDeleted: boolean }

export function leftoverProblems(accounts: readonly Leftover[]): string[] {
  return accounts.flatMap((account) => [
    ...(account.usdc > 0n ? [`${account.label} still holds ${formatUsdc(account.usdc)} USDC`] : []),
    ...(account.mustBeDeleted && !account.deleted ? [`${account.label} is not deleted`] : []),
  ])
}
