import { randomBytes } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { PrivateKey } from '@hiero-ledger/sdk'
import { config } from '@probono/shared'
import { spentBetween } from './costs.ts'
import { mandateDocument, namesDocument, pricesDocument } from './documents.ts'
import { type EnvEntry, renderEnvFile } from './env-file.ts'
import {
  associateUsdc,
  clientFor,
  createAccount,
  createTopic,
  operatorFrom,
  transferUsdc,
} from './hedera.ts'
import { balancesOf, waitFor } from './mirror.ts'
import {
  BUDGET_UNITS,
  DEFAULT_MODEL,
  DONOR_HBAR,
  DONOR_USDC_UNITS,
  gatewayEndpoint,
  LAB_HBAR,
  LAB_USDC_UNITS,
  MAX_OUTPUT_TOKENS,
  MIN_OPERATOR_HBAR_TINYBARS,
  MIN_OPERATOR_USDC_UNITS,
  NAMES,
  PER_CALL_CAP_USDC,
  PROVIDER_HBAR,
  TOPIC_MEMOS,
  UNIT_PRICE_UNITS,
} from './plan.ts'
import { assertNoEnvironment, stackPaths, writePrivateFile, writePublicFile } from './state.ts'
import { formatHbar, formatUsdc } from './usdc.ts'

type Role = 'lab' | 'donor' | 'provider'

type Ledger = {
  createdAt: string
  operator: string
  topics: Partial<Record<'requests' | 'receipts', { id: string; transactionId: string }>>
  accounts: Partial<
    Record<Role, { id: string; transactionId: string; associated?: string; funded?: string }>
  >
}

const paths = stackPaths()
const say = (line: string) => process.stdout.write(`${line}\n`)

function newKey(): PrivateKey {
  return PrivateKey.generateED25519()
}

async function main(): Promise<void> {
  await assertNoEnvironment(paths)
  const operator = await operatorFrom(process.env)
  const before = await balancesOf(operator.accountId)
  if (before.hbar < MIN_OPERATOR_HBAR_TINYBARS || before.usdc < MIN_OPERATOR_USDC_UNITS) {
    throw new Error(
      `the operator holds ${formatHbar(before.hbar)} HBAR and ${formatUsdc(before.usdc)} USDC; setup needs at least ${formatHbar(MIN_OPERATOR_HBAR_TINYBARS)} HBAR and ${formatUsdc(MIN_OPERATOR_USDC_UNITS)} USDC`,
    )
  }

  await mkdir(paths.stateDir, { mode: 0o700 })
  for (const dir of [
    paths.grantKeysDir,
    paths.recordsDir,
    paths.runsDir,
    dirname(paths.donationsFile),
  ]) {
    await mkdir(dir, { recursive: true, mode: 0o700 })
  }

  const model = process.env.LOCAL_MODEL?.trim() || DEFAULT_MODEL
  const keys = { lab: newKey(), donor: newKey(), provider: newKey() }
  const policyKey = newKey()
  const refundKey = newKey()
  const ledger: Ledger = {
    createdAt: new Date().toISOString(),
    operator: operator.accountId,
    topics: {},
    accounts: {},
  }
  const env = new Map<string, string>([
    ['LOCAL_MODEL', model],
    ['HEDERA_USDC_TOKEN_ID', config.usdc.tokenId],
    ['HEDERA_OPERATOR_ID', operator.accountId],
    ['HEDERA_OPERATOR_KEY', operator.key.toStringDer()],
    ['POLICY_KEY', policyKey.toStringDer()],
    ['REFUND_KEY', refundKey.toStringDer()],
    ['PROBONO_POLICY_KEY', policyKey.publicKey.toStringRaw()],
    ['POLICY_SIGNER_TOKEN', randomBytes(32).toString('hex')],
    ['INDEXER_DB_PASSWORD', randomBytes(24).toString('hex')],
    ['PER_CALL_CAP_USDC', PER_CALL_CAP_USDC],
    ['UNIT_PRICE_UNITS', UNIT_PRICE_UNITS.toString()],
    ['LAB_NAME', NAMES.lab],
    ['LAB_ACCOUNT_KEY', keys.lab.toStringDer()],
    ['DONOR_NAME', NAMES.donor],
    ['DONOR_ACCOUNT_KEY', keys.donor.toStringDer()],
    ['PROVIDER_NAME', NAMES.provider],
    ['PROVIDER_ACCOUNT_KEY', keys.provider.toStringDer()],
  ])
  const save = async () => {
    await writePrivateFile(paths.envFile, renderEnvFile([...env.entries()] as EnvEntry[]))
    await writePrivateFile(paths.ledgerFile, `${JSON.stringify(ledger, null, 2)}\n`)
  }
  await save()

  const client = clientFor(operator)
  try {
    for (const kind of ['requests', 'receipts'] as const) {
      const topic = await createTopic(client, TOPIC_MEMOS[kind])
      ledger.topics[kind] = { id: topic.topicId, transactionId: topic.transactionId }
      env.set(kind === 'requests' ? 'REQUEST_FEED_TOPIC_ID' : 'RECEIPT_LOG_TOPIC_ID', topic.topicId)
      await save()
      say(`topic       ${kind} ${topic.topicId} (${topic.transactionId})`)
    }

    const hbar: Record<Role, number> = { lab: LAB_HBAR, donor: DONOR_HBAR, provider: PROVIDER_HBAR }
    const envName: Record<Role, string> = {
      lab: 'LAB_ACCOUNT_ID',
      donor: 'DONOR_ACCOUNT_ID',
      provider: 'PROVIDER_ACCOUNT_ID',
    }
    for (const role of ['provider', 'lab', 'donor'] as const) {
      const created = await createAccount(client, keys[role], hbar[role], `probono:local:${role}`)
      ledger.accounts[role] = { id: created.accountId, transactionId: created.transactionId }
      env.set(envName[role], created.accountId)
      await save()
      const associated = await associateUsdc(client, created.accountId, keys[role])
      ledger.accounts[role] = { ...ledger.accounts[role], associated }
      await save()
      say(
        `account     ${role} ${created.accountId} with ${hbar[role]} HBAR, USDC associated (${created.transactionId}, ${associated})`,
      )
    }

    const usdc: Partial<Record<Role, bigint>> = { lab: LAB_USDC_UNITS, donor: DONOR_USDC_UNITS }
    for (const role of ['lab', 'donor'] as const) {
      const account = ledger.accounts[role]
      const units = usdc[role] ?? 0n
      if (!account) throw new Error(`the ${role} account was not created`)
      const funded = await transferUsdc(client, { from: operator.accountId, to: account.id, units })
      ledger.accounts[role] = { ...account, funded }
      await save()
      say(`funded      ${role} ${account.id} with ${formatUsdc(units)} USDC (${funded})`)
    }
  } finally {
    client.close()
  }

  const id = (role: Role) => ledger.accounts[role]?.id ?? ''
  await writePublicFile(
    paths.namesFile,
    `${JSON.stringify(
      namesDocument({
        lab: { name: NAMES.lab, account: id('lab') },
        donor: { name: NAMES.donor, account: id('donor') },
        provider: { name: NAMES.provider, account: id('provider') },
        endpoint: gatewayEndpoint(),
      }),
      null,
      2,
    )}\n`,
  )
  await writePublicFile(
    paths.pricesFile,
    `${JSON.stringify(pricesDocument({ model, units: UNIT_PRICE_UNITS, maxOutputTokens: MAX_OUTPUT_TOKENS }), null, 2)}\n`,
  )
  await writeFile(
    paths.mandateFile,
    `${JSON.stringify(mandateDocument({ perGrantUnits: BUDGET_UNITS, totalUnits: DONOR_USDC_UNITS }), null, 2)}\n`,
  )

  const after = await waitFor(
    'the Mirror Node to show the last transfer',
    async () => {
      const balances = await balancesOf(operator.accountId)
      return before.usdc - balances.usdc === LAB_USDC_UNITS + DONOR_USDC_UNITS
        ? balances
        : undefined
    },
    { timeoutMs: 60_000 },
  )
  const spent = spentBetween(before, after)
  say('')
  say(`model       ${model}, ${formatUsdc(UNIT_PRICE_UNITS)} USDC per call`)
  say(`names       ${paths.namesFile}`)
  say(`prices      ${paths.pricesFile}`)
  say(`env file    ${paths.envFile} (keys inside, mode 0600, git-ignored)`)
  say(
    `cost        ${formatHbar(spent.hbar)} HBAR and ${formatUsdc(spent.usdc)} USDC from ${operator.accountId}; teardown returns what is left`,
  )
  say('next        docker compose up -d --build --wait')
}

main().catch((error: unknown) => {
  process.stderr.write(`setup failed: ${error instanceof Error ? error.message : String(error)}\n`)
  process.stderr.write(
    'anything already created is listed in .state/ledger.json; ./teardown.sh returns its funds\n',
  )
  process.exitCode = 1
})
