import { readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { PrivateKey } from '@hiero-ledger/sdk'
import { spentBetween } from './costs.ts'
import { compose, docker, volumeEntries } from './docker.ts'
import { parseEnvFile } from './env-file.ts'
import { clientFor, deleteAccount, dissociateUsdc, operatorFrom, transferUsdc } from './hedera.ts'
import { balancesOf } from './mirror.ts'
import { environmentExists, stackPaths } from './state.ts'
import { formatHbar, formatUsdc } from './usdc.ts'

const paths = stackPaths()
const say = (line: string) => process.stdout.write(`${line}\n`)
const force = process.argv.includes('--force')
const RECEIPTS_VOLUME = 'probono-local_receipts'
const ENVIRONMENT_VOLUMES = [
  RECEIPTS_VOLUME,
  'probono-local_signer-registry',
  'probono-local_pgdata',
] as const

type Throwaway = { role: string; accountId: string; key: PrivateKey }

async function grantAccounts(): Promise<{ grantId: string; accountId: string }[]> {
  let files: string[]
  try {
    files = await readdir(paths.grantKeysDir)
  } catch {
    return []
  }
  const grants: { grantId: string; accountId: string }[] = []
  for (const file of files.filter((name) => /^grant-[0-9a-f]+\.json$/.test(name))) {
    const entry = JSON.parse(await readFile(join(paths.grantKeysDir, file), 'utf8')) as {
      grantId: string
      accountId: string
    }
    grants.push({ grantId: entry.grantId, accountId: entry.accountId })
  }
  return grants
}

function stopStack(): void {
  const unposted = volumeEntries(RECEIPTS_VOLUME)
  if (unposted !== null && unposted > 0 && !force) {
    throw new Error(
      `${unposted} receipt(s) are still waiting in the gateway's outbox (${RECEIPTS_VOLUME}). Start the stack, let the gateway post them, then run teardown again, or pass --force to drop them`,
    )
  }
  const down = compose(['down', '--remove-orphans'])
  if (down.status !== 0) throw new Error(`docker compose down failed: ${down.stderr.trim()}`)
  for (const volume of ENVIRONMENT_VOLUMES) {
    if (docker(['volume', 'inspect', volume]).status !== 0) continue
    const removed = docker(['volume', 'rm', volume])
    if (removed.status !== 0)
      throw new Error(`could not remove ${volume}: ${removed.stderr.trim()}`)
  }
  say(
    `stack       stopped; ${ENVIRONMENT_VOLUMES.join(', ')} removed, the model volume kept${unposted ? ` (${unposted} unposted receipt(s) dropped)` : ''}`,
  )
}

async function main(): Promise<void> {
  if (!(await environmentExists(paths))) {
    say('nothing to tear down: no .env and no .state in deploy/local')
    return
  }
  const env = parseEnvFile(await readFile(paths.envFile, 'utf8'))
  stopStack()

  const operator = await operatorFrom(env)
  const before = await balancesOf(operator.accountId)
  const client = clientFor(operator)
  const failures: string[] = []
  try {
    const policyKey = env.POLICY_KEY ? PrivateKey.fromStringDer(env.POLICY_KEY) : undefined
    const refundKey = env.REFUND_KEY ? PrivateKey.fromStringDer(env.REFUND_KEY) : undefined
    for (const grant of await grantAccounts()) {
      const { usdc } = await balancesOf(grant.accountId)
      if (usdc === 0n) continue
      if (!policyKey || !refundKey) {
        failures.push(
          `${grant.grantId} holds ${formatUsdc(usdc)} USDC but the policy or refund key is missing`,
        )
        continue
      }
      try {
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
        failures.push(
          `grant ${grant.accountId}: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }

    const throwaways: Throwaway[] = []
    for (const role of ['lab', 'donor', 'provider']) {
      const accountId = env[`${role.toUpperCase()}_ACCOUNT_ID`]
      const key = env[`${role.toUpperCase()}_ACCOUNT_KEY`]
      if (accountId && key) throwaways.push({ role, accountId, key: PrivateKey.fromStringDer(key) })
    }
    for (const account of throwaways) {
      try {
        const balances = await balancesOf(account.accountId)
        if (balances.deleted) {
          say(`account     ${account.role} ${account.accountId} was already deleted`)
          continue
        }
        if (balances.usdc > 0n) {
          const tx = await transferUsdc(client, {
            from: account.accountId,
            to: operator.accountId,
            units: balances.usdc,
            signers: [account.key],
          })
          say(
            `returned    ${formatUsdc(balances.usdc)} USDC from ${account.role} ${account.accountId} (${tx})`,
          )
        }
        const remove = () =>
          deleteAccount(client, {
            accountId: account.accountId,
            key: account.key,
            transferTo: operator.accountId,
          })
        const tx = await remove().catch(async () => {
          await dissociateUsdc(client, account.accountId, account.key)
          return remove()
        })
        say(
          `returned    ${formatHbar(balances.hbar)} HBAR from ${account.role} ${account.accountId} and deleted it (${tx})`,
        )
      } catch (error) {
        failures.push(
          `${account.role} ${account.accountId}: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
  } finally {
    client.close()
  }

  if (failures.length > 0) {
    for (const failure of failures) process.stderr.write(`not returned: ${failure}\n`)
    throw new Error(
      'some funds were not returned; .env and .state are kept so teardown can be run again',
    )
  }
  await new Promise((done) => setTimeout(done, 8_000))
  const after = await balancesOf(operator.accountId)
  const back = spentBetween(after, before)
  await rm(paths.stateDir, { recursive: true, force: true })
  await rm(paths.envFile, { force: true })
  say(
    `operator    ${operator.accountId} got back ${formatHbar(back.hbar)} HBAR and ${formatUsdc(back.usdc)} USDC, net of teardown's own fees`,
  )
  say('removed     .env and .state; topics and grant accounts stay on the ledger, empty')
}

main().catch((error: unknown) => {
  process.stderr.write(
    `teardown failed: ${error instanceof Error ? error.message : String(error)}\n`,
  )
  process.exitCode = 1
})
