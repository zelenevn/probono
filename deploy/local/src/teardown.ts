import { readFile, rm } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { PrivateKey } from '@hiero-ledger/sdk'
import { spentBetween } from './costs.ts'
import { compose, docker, volumeEntries } from './docker.ts'
import { parseEnvFile } from './env-file.ts'
import { clientFor, deleteAccount, dissociateUsdc, operatorFrom, transferUsdc } from './hedera.ts'
import { balancesOf } from './mirror.ts'
import { environmentExists, stackPaths } from './state.ts'
import {
  type GrantKey,
  type Leftover,
  leftoverProblems,
  readGrantKeys,
  receiptsGuard,
  settledBalance,
} from './teardown-rules.ts'
import { formatHbar, formatUsdc } from './usdc.ts'

const paths = stackPaths()
const say = (line: string) => process.stdout.write(`${line}\n`)
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))
const force = process.argv.includes('--force')
const RECEIPTS_VOLUME = 'probono-local_receipts'
const ENVIRONMENT_VOLUMES = [
  RECEIPTS_VOLUME,
  'probono-local_signer-registry',
  'probono-local_pgdata',
] as const
const MIRROR_READS = 6
const mirrorPause = () => sleep(3_000)

type Throwaway = { role: string; accountId: string; key: PrivateKey }

function settledUsdc(accountId: string): Promise<bigint> {
  return settledBalance(async () => (await balancesOf(accountId)).usdc, {
    maxReads: MIRROR_READS,
    wait: mirrorPause,
  })
}

function stopStack(): void {
  const unposted = volumeEntries(RECEIPTS_VOLUME)
  receiptsGuard({ unposted, force, volume: RECEIPTS_VOLUME })
  const down = compose(['down', '--remove-orphans'])
  if (down.status !== 0) throw new Error(`docker compose down failed: ${down.stderr.trim()}`)
  for (const volume of ENVIRONMENT_VOLUMES) {
    if (docker(['volume', 'inspect', volume]).status !== 0) continue
    const removed = docker(['volume', 'rm', volume])
    if (removed.status !== 0) {
      throw new Error(`could not remove ${volume}: ${removed.stderr.trim()}`)
    }
  }
  say(
    `stack       stopped; ${ENVIRONMENT_VOLUMES.join(', ')} removed, the model volume kept${unposted ? ` (${unposted} unposted receipt(s) dropped)` : ''}`,
  )
}

function throwawaysOf(env: Record<string, string>): Throwaway[] {
  const accounts: Throwaway[] = []
  for (const role of ['lab', 'donor', 'provider']) {
    const accountId = env[`${role.toUpperCase()}_ACCOUNT_ID`]
    const key = env[`${role.toUpperCase()}_ACCOUNT_KEY`]
    if (accountId && key) accounts.push({ role, accountId, key: PrivateKey.fromStringDer(key) })
  }
  return accounts
}

async function finalCheck(grants: readonly GrantKey[], throwaways: readonly Throwaway[]) {
  const leftovers: Leftover[] = []
  for (const grant of grants) {
    leftovers.push({
      label: `grant ${grant.grantId} ${grant.accountId}`,
      usdc: await settledUsdc(grant.accountId),
      deleted: false,
      mustBeDeleted: false,
    })
  }
  for (const account of throwaways) {
    const { deleted } = await balancesOf(account.accountId)
    leftovers.push({
      label: `${account.role} ${account.accountId}`,
      usdc: deleted ? 0n : await settledUsdc(account.accountId),
      deleted,
      mustBeDeleted: true,
    })
  }
  return leftoverProblems(leftovers)
}

async function main(): Promise<void> {
  if (!(await environmentExists(paths))) {
    say('nothing to tear down: no .env and no .state in deploy/local')
    return
  }
  const env = parseEnvFile(await readFile(paths.envFile, 'utf8'))
  const { grants, problems } = await readGrantKeys(paths.grantKeysDir)
  const failures: string[] = problems.map((problem) => `grant key file ${problem}`)
  stopStack()

  const operator = await operatorFrom(env)
  const before = await balancesOf(operator.accountId)
  const throwaways = throwawaysOf(env)
  const client = clientFor(operator)
  try {
    const policyKey = env.POLICY_KEY ? PrivateKey.fromStringDer(env.POLICY_KEY) : undefined
    const refundKey = env.REFUND_KEY ? PrivateKey.fromStringDer(env.REFUND_KEY) : undefined
    for (const grant of grants) {
      try {
        const usdc = await settledUsdc(grant.accountId)
        if (usdc === 0n) continue
        if (!policyKey || !refundKey) {
          failures.push(
            `grant ${grant.grantId} holds ${formatUsdc(usdc)} USDC, but the policy or refund key is missing`,
          )
          continue
        }
        const tx = await transferUsdc(client, {
          from: grant.accountId,
          to: operator.accountId,
          units: usdc,
          signers: [policyKey, refundKey],
        })
        say(
          `returned    ${formatUsdc(usdc)} USDC from grant ${grant.grantId} ${grant.accountId} (${tx})`,
        )
      } catch (error) {
        failures.push(`grant ${grant.accountId}: ${messageOf(error)}`)
      }
    }

    for (const account of throwaways) {
      try {
        const balances = await balancesOf(account.accountId)
        if (balances.deleted) {
          say(`account     ${account.role} ${account.accountId} was already deleted`)
          continue
        }
        const usdc = await settledUsdc(account.accountId)
        if (usdc > 0n) {
          const tx = await transferUsdc(client, {
            from: account.accountId,
            to: operator.accountId,
            units: usdc,
            signers: [account.key],
          })
          say(
            `returned    ${formatUsdc(usdc)} USDC from ${account.role} ${account.accountId} (${tx})`,
          )
        }
        const remove = () =>
          deleteAccount(client, {
            accountId: account.accountId,
            key: account.key,
            transferTo: operator.accountId,
          })
        const tx = await remove().catch(async (first: unknown) => {
          try {
            await dissociateUsdc(client, account.accountId, account.key)
            return await remove()
          } catch (second) {
            throw new Error(
              `delete failed (${messageOf(first)}); after dissociating USDC: ${messageOf(second)}`,
            )
          }
        })
        say(
          `returned    ${formatHbar(balances.hbar)} HBAR from ${account.role} ${account.accountId} and deleted it (${tx})`,
        )
      } catch (error) {
        failures.push(`${account.role} ${account.accountId}: ${messageOf(error)}`)
      }
    }
  } finally {
    client.close()
  }

  await mirrorPause()
  try {
    failures.push(...(await finalCheck(grants, throwaways)))
  } catch (error) {
    failures.push(`the final check could not read the Mirror Node: ${messageOf(error)}`)
  }
  if (failures.length > 0) {
    for (const failure of failures) process.stderr.write(`not done: ${failure}\n`)
    throw new Error('.env and .state are kept, with every key, so teardown can be run again')
  }
  const after = await balancesOf(operator.accountId)
  const back = spentBetween(after, before)
  await rm(paths.stateDir, { recursive: true, force: true })
  await rm(paths.envFile, { force: true })
  say(
    `operator    ${operator.accountId} got back ${formatHbar(back.hbar)} HBAR and ${formatUsdc(back.usdc)} USDC, net of teardown's own fees`,
  )
  say('checked     every grant account holds no USDC and the three throwaway accounts are deleted')
  say('removed     .env and .state; topics and grant accounts stay on the ledger')
}

main().catch((error: unknown) => {
  process.stderr.write(`teardown failed: ${messageOf(error)}\n`)
  process.exitCode = 1
})
