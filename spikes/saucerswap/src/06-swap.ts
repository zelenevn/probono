import {
  AccountCreateTransaction,
  AccountDeleteTransaction,
  AccountId,
  Hbar,
  PrivateKey,
  TokenAssociateTransaction,
  TokenId,
  TransferTransaction,
} from '@hiero-ledger/sdk'
import {
  balances,
  clientFor,
  contractCall,
  loadOperator,
  type MirrorTransaction,
  mirrorTxId,
  recipientAddress,
  TINYBAR_PER_HBAR,
  waitForMirror,
} from './ledger.ts'
import { abi, evmAddress, ids, mirrorGet, v1AmountOut } from './saucerswap.ts'

const SWAP_TINYBAR = 1n * TINYBAR_PER_HBAR
const SLIPPAGE_BPS = 50n
const GAS = 400_000
const DEADLINE_SECONDS = 120
const STARTING_HBAR = 6

const operator = await loadOperator()
const operatorClient = clientFor(operator)
const key = PrivateKey.generateED25519()
const created = await new AccountCreateTransaction().setKeyWithoutAlias(key.publicKey).setInitialBalance(new Hbar(STARTING_HBAR)).execute(operatorClient)
const accountId = (await created.getReceipt(operatorClient)).accountId?.toString()
if (!accountId) throw new Error('the throwaway account was not created')
console.log(`throwaway ${accountId} created ${mirrorTxId(created.transactionId)}`)
const client = clientFor({ accountId, key })

const associate = await new TokenAssociateTransaction()
  .setAccountId(AccountId.fromString(accountId))
  .setTokenIds([TokenId.fromString(ids.usdc)])
  .freezeWith(client)
  .sign(key)
await (await associate.execute(client)).getReceipt(client)
console.log(`associated USDC ${mirrorTxId(associate.transactionId!)}`)
await waitForMirror(mirrorTxId(associate.transactionId!))
const recipient = await recipientAddress(accountId)

async function swap(minOut: bigint): Promise<{ txId: string; tx: MirrorTransaction; signedToMirrorMs: number }> {
  const deadline = BigInt(Math.floor(Date.now() / 1000) + DEADLINE_SECONDS)
  const data = abi.encodeFunctionData('swapExactETHForTokens', [minOut, [evmAddress(ids.whbarToken), evmAddress(ids.usdc)], recipient, deadline])
  const transaction = contractCall(ids.v1Router, data, SWAP_TINYBAR, GAS).freezeWith(client)
  await transaction.sign(key)
  const txId = mirrorTxId(transaction.transactionId!)
  const signedAt = Date.now()
  const response = await transaction.execute(client)
  await response.getReceiptQuery().setValidateStatus(false).execute(client)
  const { tx } = await waitForMirror(txId)
  return { txId, tx, signedToMirrorMs: Date.now() - signedAt }
}

function moved(tx: MirrorTransaction) {
  const hbar = tx.transfers.filter((entry) => entry.account === accountId).reduce((sum, entry) => sum + BigInt(entry.amount), 0n)
  const usdc = tx.token_transfers
    .filter((entry) => entry.account === accountId && entry.token_id === ids.usdc)
    .reduce((sum, entry) => sum + BigInt(entry.amount), 0n)
  return { hbarTinybar: hbar.toString(), usdcMicro: usdc.toString(), fee: tx.charged_tx_fee }
}

async function revertReason(txId: string): Promise<string> {
  const result = await mirrorGet<{ error_message?: string }>(`/api/v1/contracts/results/${txId}`)
  const message = result.error_message ?? ''
  if (!message.startsWith('0x08c379a0')) return message
  return Buffer.from(message.slice(138), 'hex').toString('utf8').replace(/\0+$/, '')
}

let received = 0n
let verdict = { firstOk: false, secondRefused: false }
try {
  const quoteBefore = await v1AmountOut(SWAP_TINYBAR)
  const minOut = (quoteBefore * (10_000n - SLIPPAGE_BPS)) / 10_000n
  const first = await swap(minOut)
  const firstMoved = moved(first.tx)
  console.log(
    JSON.stringify({ step: 'swap within the minimum', quote: quoteBefore.toString(), minOut: minOut.toString(), txId: first.txId, result: first.tx.result, consensus: first.tx.consensus_timestamp, signedToMirrorMs: first.signedToMirrorMs, ...firstMoved }),
  )

  const quoteAgain = await v1AmountOut(SWAP_TINYBAR)
  const aboveQuote = quoteAgain + 1n
  const second = await swap(aboveQuote)
  const secondMoved = moved(second.tx)
  console.log(
    JSON.stringify({ step: 'swap above the quote', quote: quoteAgain.toString(), minOut: aboveQuote.toString(), txId: second.txId, result: second.tx.result, reason: await revertReason(second.txId), signedToMirrorMs: second.signedToMirrorMs, ...secondMoved }),
  )
  received = BigInt(firstMoved.usdcMicro) + BigInt(secondMoved.usdcMicro)
  verdict = {
    firstOk: first.tx.result === 'SUCCESS' && BigInt(firstMoved.usdcMicro) >= minOut && BigInt(firstMoved.hbarTinybar) < 0n,
    secondRefused: second.tx.result !== 'SUCCESS' && secondMoved.usdcMicro === '0' && BigInt(secondMoved.hbarTinybar) === -BigInt(secondMoved.fee),
  }
} finally {
  await returnAndDelete()
}

async function returnAndDelete(): Promise<void> {
  if (received === 0n) {
    await new Promise((resolve) => setTimeout(resolve, 10_000))
    received = (await balances(accountId!, ids.usdc)).token
  }
  if (received > 0n) {
    const back = await new TransferTransaction()
      .addTokenTransfer(TokenId.fromString(ids.usdc), AccountId.fromString(accountId!), -Number(received))
      .addTokenTransfer(TokenId.fromString(ids.usdc), AccountId.fromString(operator.accountId), Number(received))
      .freezeWith(client)
      .sign(key)
    await (await back.execute(client)).getReceipt(client)
    console.log(`returned ${received} micro-USDC ${mirrorTxId(back.transactionId!)}`)
  }
  const removed = await new AccountDeleteTransaction()
    .setAccountId(AccountId.fromString(accountId!))
    .setTransferAccountId(AccountId.fromString(operator.accountId))
    .freezeWith(client)
    .sign(key)
  await (await removed.execute(client)).getReceipt(client)
  console.log(`deleted ${accountId} ${mirrorTxId(removed.transactionId!)}, HBAR returned to ${operator.accountId}`)
}

const { firstOk, secondRefused } = verdict
console.log(`within minimum settled: ${firstOk}; above quote refused with only the fee charged: ${secondRefused}`)
operatorClient.close()
client.close()
if (!firstOk || !secondRefused) process.exit(1)
