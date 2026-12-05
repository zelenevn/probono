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
  MANDATE_TOTAL_UNITS,
  mandateFile,
  mirrorUrl,
  need,
  OPERATOR_HBAR_LIMIT_TINYBAR,
  OPERATOR_LIMIT_UNITS,
  stackEnv,
  stackRoot,
  stateDir,
  transfersFile,
} from './stack.ts'

type Transfer = {
  transactionId: string
  units: string
  to: string
  asset?: 'hbar'
  status?: 'pending' | 'failed'
}

async function previousTransfers(): Promise<Transfer[]> {
  try {
    return JSON.parse(await readFile(transfersFile, 'utf8')) as Transfer[]
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

async function saveTransfers(transfers: readonly Transfer[]): Promise<void> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 })
  await writeFile(transfersFile, `${JSON.stringify(transfers, null, 2)}\n`, { mode: 0o600 })
}

async function ledgerResult(transactionId: string): Promise<string | null> {
  const response = await fetch(`${mirrorUrl}/api/v1/transactions/${transactionId}`, {
    signal: AbortSignal.timeout(15_000),
  })
  if (response.status === 404) return null
  if (!response.ok)
    throw new Error(`the Mirror Node answered ${response.status} for ${transactionId}`)
  const answer = (await response.json()) as { transactions?: { result?: string }[] }
  return answer.transactions?.[0]?.result ?? null
}

async function resolvePending(transfers: Transfer[]): Promise<Transfer[]> {
  const resolved: Transfer[] = []
  for (const entry of transfers) {
    if (entry.status !== 'pending') {
      resolved.push(entry)
      continue
    }
    const result = await ledgerResult(entry.transactionId)
    if (result === null) {
      throw new Error(
        `the transfer ${entry.transactionId} is still pending and the Mirror Node does not show it; run again in a minute, and resolve it by hand in ${transfersFile} only if it never appears`,
      )
    }
    const { status: _pending, ...done } = entry
    resolved.push(result === 'SUCCESS' ? done : { ...entry, status: 'failed' })
    process.stdout.write(`the pending transfer ${entry.transactionId} ended ${result}\n`)
  }
  return resolved
}

function sentSoFar(transfers: readonly Transfer[], asset: 'usdc' | 'hbar'): bigint {
  return transfers
    .filter((entry) => entry.status !== 'failed' && (entry.asset === 'hbar') === (asset === 'hbar'))
    .reduce((sum, entry) => sum + BigInt(entry.units), 0n)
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
const transfers = await resolvePending(await previousTransfers())
await saveTransfers(transfers)
const sent = sentSoFar(transfers, 'usdc')
if (sent + amount > OPERATOR_LIMIT_UNITS) {
  throw new Error(
    `the operator has sent ${formatUsdc(sent)} USDC for this demo; ${formatUsdc(amount)} more would pass the ${formatUsdc(OPERATOR_LIMIT_UNITS)} USDC limit`,
  )
}
const sentHbar = sentSoFar(transfers, 'hbar')
if (sentHbar + tinybar > OPERATOR_HBAR_LIMIT_TINYBAR) {
  throw new Error(
    `the operator has sent ${formatHbar(sentHbar)} HBAR for this demo; ${formatHbar(tinybar)} more would pass the ${formatHbar(OPERATOR_HBAR_LIMIT_TINYBAR)} HBAR limit`,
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
    const frozen = transfer.freezeWith(client)
    const sdkId = frozen.transactionId
    if (!sdkId) throw new Error('the frozen transfer has no transaction ID')
    const transactionId = toMirrorTxId(sdkId.toString())
    const pending: Transfer[] = [
      ...(amount > 0n ? [{ transactionId, units: amount.toString(), to: donor }] : []),
      ...(tinybar > 0n
        ? [{ transactionId, units: tinybar.toString(), to: donor, asset: 'hbar' as const }]
        : []),
    ]
    await saveTransfers([
      ...transfers,
      ...pending.map((entry) => ({ ...entry, status: 'pending' as const })),
    ])
    const response = await frozen.execute(client)
    await response.getReceipt(client)
    transfers.push(...pending)
    await saveTransfers(transfers)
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
  totalBudgetUsdc: formatUsdc(MANDATE_TOTAL_UNITS),
}
await writeFile(mandateFile, `${JSON.stringify(mandate, null, 2)}\n`, { mode: 0o600 })
process.stdout.write(
  `mandate ${mandateFile}: ${mandate.maxPerGrantUsdc} USDC per grant, ${mandate.totalBudgetUsdc} USDC in total\n`,
)
process.stdout.write(
  `operator transfers for this demo so far: ${formatUsdc(sent + amount)} USDC of ${formatUsdc(OPERATOR_LIMIT_UNITS)}, ${formatHbar(sentHbar + tinybar)} HBAR of ${formatHbar(OPERATOR_HBAR_LIMIT_TINYBAR)}\n`,
)
