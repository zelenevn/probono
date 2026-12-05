import { AccountAllowanceApproveTransaction, AccountId, TokenId } from '@hiero-ledger/sdk'
import {
  balances,
  clientFor,
  contractCall,
  gasPriceTinybar,
  loadOperator,
  mirrorTxId,
  recipientAddress,
  TINYBAR_PER_HBAR,
  waitForMirror,
} from './ledger.ts'
import {
  abi,
  evmAddress,
  ids,
  microUsdcFor,
  mirrorGet,
  referenceRate,
  referenceUsdcPerHbarMicro,
  v1Pair,
  v1Pool,
  view,
} from './saucerswap.ts'

const MAX_SPEND_TINYBAR = 300n * TINYBAR_PER_HBAR
const MAX_USDC_MICRO = 12_000_000n
const OPERATOR_FLOOR_TINYBAR = 300n * TINYBAR_PER_HBAR
const GAS = 8_000_000
const OTHER_FEES_TINYBAR = 2n * TINYBAR_PER_HBAR
const confirmed = process.argv.includes('--confirm')
const alreadySpentArg = process.argv.indexOf('--already-spent')
const alreadySpent = alreadySpentArg === -1 ? 0n : BigInt(process.argv[alreadySpentArg + 1] ?? '0')

const operator = await loadOperator()
if (await v1Pair()) throw new Error('a V1 pair for WHBAR and USDC already exists; nothing to create')

const { current_rate: rate, timestamp: rateTimestamp } = await referenceRate()
const [feeTinycent] = await view<[bigint]>(ids.v1Factory, 'pairCreateFee')
const feeTinybar = (feeTinycent * BigInt(rate.hbar_equivalent)) / BigInt(rate.cent_equivalent)
const feeSent = (feeTinybar * 101n) / 100n
const gasCost = BigInt(GAS) * (await gasPriceTinybar())
const allowance = await usdcAllowance(operator.accountId)
const approvalFee = OTHER_FEES_TINYBAR
const byHbarBudget = MAX_SPEND_TINYBAR - alreadySpent - feeSent - gasCost - approvalFee
const byUsdcBudget = (MAX_USDC_MICRO * BigInt(rate.hbar_equivalent) * 10_000n) / BigInt(rate.cent_equivalent)
const liquidityTinybar = byHbarBudget < byUsdcBudget ? byHbarBudget : byUsdcBudget
const liquidityUsdc = microUsdcFor(liquidityTinybar, rate)
const before = await balances(operator.accountId, ids.usdc)

const plan = {
  operator: operator.accountId,
  rate: { ...rate, mirrorTimestamp: rateTimestamp, microUsdcPerHbar: referenceUsdcPerHbarMicro(rate).toString() },
  feeTinycent: feeTinycent.toString(),
  feeTinybar: feeTinybar.toString(),
  feeSentTinybar: feeSent.toString(),
  gasCostTinybar: gasCost.toString(),
  liquidityTinybar: liquidityTinybar.toString(),
  liquidityMicroUsdc: liquidityUsdc.toString(),
  alreadySpentTinybar: alreadySpent.toString(),
  existingAllowanceMicroUsdc: allowance.toString(),
  worstCaseSpendTinybar: MAX_SPEND_TINYBAR.toString(),
  operatorBefore: { tinybar: before.tinybar.toString(), microUsdc: before.token.toString() },
}
console.log(JSON.stringify(plan, null, 2))

if (before.tinybar - MAX_SPEND_TINYBAR < OPERATOR_FLOOR_TINYBAR) {
  throw new Error('the operator would be left with less than 300 HBAR; stopping to ask')
}
if (before.token < liquidityUsdc) throw new Error('the operator holds less USDC than the pool needs')
if (liquidityUsdc > MAX_USDC_MICRO) throw new Error('the plan exceeds 12 USDC')
if (!confirmed) {
  console.log('plan only; run again with --confirm to create the pool')
  process.exit(0)
}

const client = clientFor(operator)
if (allowance < liquidityUsdc) {
  const approve = await new AccountAllowanceApproveTransaction()
    .approveTokenAllowance(TokenId.fromString(ids.usdc), AccountId.fromString(operator.accountId), AccountId.fromString(ids.v1Router), Number(liquidityUsdc))
    .execute(client)
  await approve.getReceipt(client)
  console.log(`allowance ${mirrorTxId(approve.transactionId)}`)
}

const deadline = BigInt(Math.floor(Date.now() / 1000) + 300)
const data = abi.encodeFunctionData('addLiquidityETHNewPool', [
  evmAddress(ids.usdc),
  liquidityUsdc,
  liquidityUsdc,
  liquidityTinybar,
  await recipientAddress(operator.accountId),
  deadline,
])
const signedAt = Date.now()
const create = await contractCall(ids.v1Router, data, liquidityTinybar + feeSent, GAS).execute(client)
const createId = mirrorTxId(create.transactionId)
console.log(`create ${createId}`)
const receipt = await create.getReceiptQuery().setValidateStatus(false).execute(client)
console.log(`receipt ${receipt.status.toString()} after ${Date.now() - signedAt} ms`)
const { tx, seenAfterMs } = await waitForMirror(createId)
console.log(`mirror ${tx.result} after ${Date.now() - signedAt} ms from signing (${seenAfterMs} ms of polling), fee ${tx.charged_tx_fee}`)

if (tx.result !== 'SUCCESS') throw new Error(`pool creation ended with ${tx.result}`)
const pool = await v1Pool()
if (!pool) throw new Error('the pair does not show on the factory after creation')
const after = await balances(operator.accountId, ids.usdc)
const lp = await balances(operator.accountId, pool.lpToken)
console.log(
  JSON.stringify(
    {
      pair: pool.pair,
      lpToken: pool.lpToken,
      reserves: { tinybar: pool.tinybar.toString(), microUsdc: pool.usdc.toString() },
      operatorLp: lp.token.toString(),
      operatorAfter: { tinybar: after.tinybar.toString(), microUsdc: after.token.toString() },
      spentTinybar: (before.tinybar - after.tinybar).toString(),
      spentMicroUsdc: (before.token - after.token).toString(),
    },
    null,
    2,
  ),
)
if (after.tinybar < OPERATOR_FLOOR_TINYBAR) console.log('warning: the operator holds less than 300 HBAR')
client.close()

async function usdcAllowance(owner: string): Promise<bigint> {
  type Allowances = { allowances: { spender: string; token_id: string; amount: number }[] }
  const body = await mirrorGet<Allowances>(`/api/v1/accounts/${owner}/allowances/tokens`)
  const entry = body.allowances.find((item) => item.spender === ids.v1Router && item.token_id === ids.usdc)
  return BigInt(entry?.amount ?? 0)
}
