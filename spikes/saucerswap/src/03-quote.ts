import { abi, deviationBps, ids, mirrorCall, referenceRate, referenceUsdcPerHbarMicro, v2Path } from './saucerswap.ts'

const outputToken = process.argv[2] ?? ids.usdc
const fee = Number(process.argv[3] ?? 3000)
const sizesHbar = [1n, 5n, 20n]
const TINYBAR = 100_000_000n

const { current_rate: rate } = await referenceRate()
const reference = referenceUsdcPerHbarMicro(rate)
const path = v2Path([ids.whbarToken, outputToken], [fee])
console.log(`route WHBAR ${ids.whbarToken} -> fee ${fee} -> ${outputToken}; reference ${reference} micro per HBAR`)

let firstPerHbar: bigint | undefined
for (const hbar of sizesHbar) {
  try {
    const result = await mirrorCall(ids.v2Quoter, abi.encodeFunctionData('quoteExactInput', [path, hbar * TINYBAR]))
    const [amountOut] = abi.decodeFunctionResult('quoteExactInput', result) as unknown as [bigint]
    const perHbar = amountOut / hbar
    firstPerHbar ??= perHbar
    const impact = ((firstPerHbar - perHbar) * 10_000n) / firstPerHbar
    console.log(
      `${hbar} HBAR -> ${amountOut} out (${perHbar} per HBAR), moved ${impact} bps from the 1 HBAR quote, ${deviationBps(perHbar, reference)} bps from reference`,
    )
  } catch (error) {
    console.log(`${hbar} HBAR -> no quote: ${(error as Error).message}`)
  }
}
