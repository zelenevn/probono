import { AccountAllowanceApproveTransaction, AccountId, TokenId } from '@hiero-ledger/sdk'
import { balances, clientFor, contractCall, loadOperator, mirrorTxId, recipientAddress, waitForMirror } from './ledger.ts'
import { abi, evmAddress, ids, v1Pool } from './saucerswap.ts'

const GAS = 3_000_000
const SLIPPAGE_BPS = 100n
const confirmed = process.argv.includes('--confirm')

const operator = await loadOperator()
const pool = await v1Pool()
if (!pool) throw new Error('no V1 pair for WHBAR and USDC')
const lp = (await balances(operator.accountId, pool.lpToken)).token
if (lp === 0n) throw new Error(`the operator holds no LP token ${pool.lpToken}`)
const expectedUsdc = (pool.usdc * lp) / pool.lpSupply
const expectedTinybar = (pool.tinybar * lp) / pool.lpSupply
const minUsdc = (expectedUsdc * (10_000n - SLIPPAGE_BPS)) / 10_000n
const minTinybar = (expectedTinybar * (10_000n - SLIPPAGE_BPS)) / 10_000n

console.log(
  JSON.stringify(
    {
      pair: pool.pair,
      lpToken: pool.lpToken,
      lpHeld: lp.toString(),
      lpSupply: pool.lpSupply.toString(),
      expected: { tinybar: expectedTinybar.toString(), microUsdc: expectedUsdc.toString() },
      minimum: { tinybar: minTinybar.toString(), microUsdc: minUsdc.toString() },
    },
    null,
    2,
  ),
)
if (!confirmed) {
  console.log('plan only; run again with --confirm to withdraw')
  process.exit(0)
}

const client = clientFor(operator)
const approve = await new AccountAllowanceApproveTransaction()
  .approveTokenAllowance(TokenId.fromString(pool.lpToken), AccountId.fromString(operator.accountId), AccountId.fromString(ids.v1Router), Number(lp))
  .execute(client)
await approve.getReceipt(client)
console.log(`LP allowance ${mirrorTxId(approve.transactionId)}`)

const deadline = BigInt(Math.floor(Date.now() / 1000) + 300)
const data = abi.encodeFunctionData('removeLiquidityETH', [
  evmAddress(ids.usdc),
  lp,
  minUsdc,
  minTinybar,
  await recipientAddress(operator.accountId),
  deadline,
])
const response = await contractCall(ids.v1Router, data, 0n, GAS).execute(client)
const txId = mirrorTxId(response.transactionId)
await response.getReceiptQuery().setValidateStatus(false).execute(client)
const { tx } = await waitForMirror(txId)
console.log(`withdraw ${txId} ${tx.result}`)
client.close()
if (tx.result !== 'SUCCESS') process.exit(1)
