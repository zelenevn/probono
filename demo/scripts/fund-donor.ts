import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { Client, Hbar, HbarUnit, PrivateKey, TokenId, TransferTransaction } from '@hiero-ledger/sdk'
import { config, toMirrorTxId } from '@probono/shared'
import {
  formatHbar,
  formatUsdc,
  hbarUnits,
  loadJob,
  loadPayerAccount,
  plannedCalls,
  usdcUnits,
} from '@probono/tools'
import {
  demoRoot,
  mandateFile,
  need,
  OPERATOR_LIMIT_UNITS,
  stackEnv,
  stackRoot,
  stateDir,
  transfersFile,
} from './stack.ts'

type Transfer = { transactionId: string; units: string; to: string; asset?: 'hbar' }

async function previousTransfers(): Promise<Transfer[]> {
  try {
    return JSON.parse(await readFile(transfersFile, 'utf8')) as Transfer[]
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

async function unitPrice(model: string): Promise<bigint> {
  const prices = JSON.parse(await readFile(join(stackRoot, '.state', 'prices.json'), 'utf8')) as {
    models: Record<string, { amount: string }[]>
  }
  const tier = prices.models[model]?.[0]
  if (!tier) throw new Error(`deploy/local/.state/prices.json has no price for ${model}`)
  return BigInt(tier.amount)
}

const { values } = parseArgs({
  options: { amount: { type: 'string', default: '0' }, hbar: { type: 'string', default: '0' } },
})
const amount = usdcUnits(values.amount ?? '')
if (amount === null) throw new Error('--amount must be a USDC amount, like 0.05')
const tinybar = hbarUnits(values.hbar ?? '')
if (tinybar === null || tinybar > 600_000_000n)
  throw new Error('--hbar must be an HBAR amount of at most 6')
const env = await stackEnv()
const donor = need(env, 'DONOR_ACCOUNT_ID')
const transfers = await previousTransfers()
const sent = transfers
  .filter((entry) => entry.asset !== 'hbar')
  .reduce((sum, entry) => sum + BigInt(entry.units), 0n)
if (sent + amount > OPERATOR_LIMIT_UNITS) {
  throw new Error(
    `the operator has sent ${formatUsdc(sent)} USDC for this demo; ${formatUsdc(amount)} more would pass the ${formatUsdc(OPERATOR_LIMIT_UNITS)} USDC limit`,
  )
}
await mkdir(stateDir, { recursive: true, mode: 0o700 })
if (amount > 0n || tinybar > 0n) {
  const operator = await loadPayerAccount({
    AGENT_ACCOUNT_ID: need(env, 'HEDERA_OPERATOR_ID'),
    AGENT_ACCOUNT_KEY: need(env, 'HEDERA_OPERATOR_KEY'),
  })
  const key = PrivateKey.fromStringDer(operator.privateKey.toStringDer())
  const client = Client.forTestnet().setOperator(operator.accountId, key)
  try {
    const token = TokenId.fromString(config.usdc.tokenId)
    const transfer = new TransferTransaction().setTransactionMemo('probono demo: donor top-up')
    if (amount > 0n) {
      transfer
        .addTokenTransfer(token, operator.accountId, -amount)
        .addTokenTransfer(token, donor, amount)
    }
    if (tinybar > 0n) {
      transfer
        .addHbarTransfer(operator.accountId, Hbar.from((-tinybar).toString(), HbarUnit.Tinybar))
        .addHbarTransfer(donor, Hbar.from(tinybar.toString(), HbarUnit.Tinybar))
    }
    const response = await transfer.execute(client)
    await response.getReceipt(client)
    const transactionId = toMirrorTxId(response.transactionId.toString())
    if (amount > 0n) transfers.push({ transactionId, units: amount.toString(), to: donor })
    if (tinybar > 0n)
      transfers.push({ transactionId, units: tinybar.toString(), to: donor, asset: 'hbar' })
    await writeFile(transfersFile, `${JSON.stringify(transfers, null, 2)}\n`, { mode: 0o600 })
    process.stdout.write(
      `sent ${formatUsdc(amount)} USDC and ${formatHbar(tinybar)} HBAR from the operator to the donor ${donor}\n`,
    )
    process.stdout.write(`transaction ${transactionId}\n`)
  } finally {
    client.close()
  }
}
const job = await loadJob(demoRoot)
const budget = BigInt(plannedCalls(job)) * (await unitPrice(job.settings.model))
const mandate = {
  maxPerGrantUsdc: formatUsdc(budget),
  maxSharePercent: 100,
  totalBudgetUsdc: formatUsdc(OPERATOR_LIMIT_UNITS),
}
await writeFile(mandateFile, `${JSON.stringify(mandate, null, 2)}\n`, { mode: 0o600 })
process.stdout.write(
  `mandate ${mandateFile}: ${mandate.maxPerGrantUsdc} USDC per grant, ${mandate.totalBudgetUsdc} USDC in total\n`,
)
process.stdout.write(
  `operator transfers for this demo so far: ${formatUsdc(sent + amount)} USDC of ${formatUsdc(OPERATOR_LIMIT_UNITS)}\n`,
)
