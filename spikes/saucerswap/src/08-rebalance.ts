import { AccountAllowanceApproveTransaction, AccountId, TokenId } from '@hiero-ledger/sdk'
import { balances, clientFor, contractCall, loadOperator, mirrorTxId, recipientAddress, waitForMirror } from './ledger.ts'
import { rebalancePlan } from './rebalance.ts'
import { abi, evmAddress, ids, mirrorGet, referenceRate, v1Pool, view } from './saucerswap.ts'

const SLIPPAGE_BPS = 50
const GAS = 1_200_000
const DEADLINE_SECONDS = 120
const confirmed = process.argv.includes('--confirm')

async function usdcAllowance(owner: string): Promise<bigint> {
  type Allowances = { allowances: { spender: string; token_id: string; amount: number }[] }
  const body = await mirrorGet<Allowances>(`/api/v1/accounts/${owner}/allowances/tokens`)
  const entry = body.allowances.find((item) => item.spender === ids.v1Router && item.token_id === ids.usdc)
  return BigInt(entry?.amount ?? 0)
}

const operator = await loadOperator()
const pool = await v1Pool()
if (!pool) throw new Error('no V1 pair for WHBAR and USDC')
const { current_rate: rate, timestamp } = await referenceRate()
const plan = rebalancePlan(pool, rate, SLIPPAGE_BPS)
const path = [evmAddress(ids.usdc), evmAddress(ids.whbarToken)]
const [routerAmounts] =
  plan.usdcIn > 0n ? await view<[bigint[]]>(ids.v1Router, 'getAmountsOut', [plan.usdcIn, path]) : [[0n, 0n]]
const routerHbarOut = routerAmounts.at(-1) ?? 0n
const held = await balances(operator.accountId, ids.usdc)
const allowance = await usdcAllowance(operator.accountId)

console.log(
  JSON.stringify(
    {
      pair: pool.pair,
      reserves: { tinybar: pool.tinybar.toString(), microUsdc: pool.usdc.toString() },
      poolMicroUsdcPerHbar: plan.priceBefore.toString(),
      target: {
        microUsdcPerHbar: plan.targetMicroUsdcPerHbar.toString(),
        rate: `${rate.cent_equivalent} cents per ${rate.hbar_equivalent} HBAR`,
        mirrorTimestamp: timestamp,
      },
      trade: {
        operator: operator.accountId,
        usdcIn: plan.usdcIn.toString(),
        hbarOutComputed: plan.hbarOut.toString(),
        hbarOutRouter: routerHbarOut.toString(),
        minHbarOut: plan.minHbarOut.toString(),
        slippageBps: SLIPPAGE_BPS,
        poolMicroUsdcPerHbarAfter: plan.priceAfter.toString(),
      },
      operatorMicroUsdc: held.token.toString(),
      routerAllowanceMicroUsdc: allowance.toString(),
    },
    null,
    2,
  ),
)

if (plan.usdcIn === 0n) {
  console.log('the pool already pays at least Hedera rate for HBAR; nothing to trade')
  process.exit(0)
}
if (routerHbarOut !== plan.hbarOut) {
  throw new Error(`the router quotes ${routerHbarOut} tinybar, the plan computed ${plan.hbarOut}; not trading`)
}
if (!confirmed) {
  console.log('plan only; run again with --confirm to trade')
  process.exit(0)
}
if (held.token < plan.usdcIn) throw new Error('the operator holds less USDC than the trade needs')

const client = clientFor(operator)
if (allowance < plan.usdcIn) {
  const approve = await new AccountAllowanceApproveTransaction()
    .approveTokenAllowance(TokenId.fromString(ids.usdc), AccountId.fromString(operator.accountId), AccountId.fromString(ids.v1Router), Number(plan.usdcIn))
    .execute(client)
  await approve.getReceipt(client)
  console.log(`allowance ${mirrorTxId(approve.transactionId)}`)
}
const deadline = BigInt(Math.floor(Date.now() / 1000) + DEADLINE_SECONDS)
const data = abi.encodeFunctionData('swapExactTokensForETH', [
  plan.usdcIn,
  plan.minHbarOut,
  path,
  await recipientAddress(operator.accountId),
  deadline,
])
const response = await contractCall(ids.v1Router, data, 0n, GAS).execute(client)
const txId = mirrorTxId(response.transactionId)
await response.getReceiptQuery().setValidateStatus(false).execute(client)
const { tx } = await waitForMirror(txId)
const after = await v1Pool()
console.log(
  JSON.stringify(
    {
      swap: txId,
      result: tx.result,
      fee: tx.charged_tx_fee,
      reserves: after ? { tinybar: after.tinybar.toString(), microUsdc: after.usdc.toString() } : null,
      poolMicroUsdcPerHbar: after ? ((after.usdc * 100_000_000n) / after.tinybar).toString() : null,
    },
    null,
    2,
  ),
)
client.close()
if (tx.result !== 'SUCCESS') process.exit(1)
