import {
  abi,
  deviationBps,
  ids,
  mirrorCall,
  referenceRate,
  referenceUsdcPerHbarMicro,
  v1AmountOut,
  v1Pool,
  v2Path,
} from './saucerswap.ts'

const sizesHbar = [1n, 5n, 20n]
const TINYBAR = 100_000_000n
const v2Index = process.argv.indexOf('--v2')

async function v2AmountOut(token: string, fee: number, tinybar: bigint): Promise<bigint> {
  const path = v2Path([ids.whbarToken, token], [fee])
  const result = await mirrorCall(ids.v2Quoter, abi.encodeFunctionData('quoteExactInput', [path, tinybar]))
  const [amountOut] = abi.decodeFunctionResult('quoteExactInput', result) as unknown as [bigint]
  return amountOut
}

const { current_rate: rate, timestamp } = await referenceRate()
const reference = referenceUsdcPerHbarMicro(rate)
let quoteOf: (tinybar: bigint) => Promise<bigint>
if (v2Index === -1) {
  const pool = await v1Pool()
  console.log(
    `route V1 WHBAR ${ids.whbarToken} -> USDC ${ids.usdc} via pair ${pool?.pair ?? 'none'}, fee 0.30 %; reserves ${pool?.tinybar} tinybar / ${pool?.usdc} micro-USDC`,
  )
  quoteOf = v1AmountOut
} else {
  const token = process.argv[v2Index + 1] ?? ids.usdc
  const fee = Number(process.argv[v2Index + 2] ?? 3000)
  console.log(`route V2 WHBAR ${ids.whbarToken} -> fee ${fee} -> ${token}`)
  quoteOf = (tinybar) => v2AmountOut(token, fee, tinybar)
}
console.log(`reference ${reference} micro-USDC per HBAR (${rate.cent_equivalent} cents per ${rate.hbar_equivalent} HBAR, Mirror Node ${timestamp})`)

let firstPerHbar: bigint | undefined
for (const hbar of sizesHbar) {
  try {
    const amountOut = await quoteOf(hbar * TINYBAR)
    const perHbar = amountOut / hbar
    firstPerHbar ??= perHbar
    const moved = ((firstPerHbar - perHbar) * 10_000n) / firstPerHbar
    console.log(
      `${hbar} HBAR -> ${amountOut} micro-USDC (${perHbar} per HBAR); ${moved} bps below the 1 HBAR quote; ${deviationBps(perHbar, reference)} bps from the reference`,
    )
  } catch (error) {
    console.log(`${hbar} HBAR -> no quote: ${(error as Error).message}`)
  }
}
