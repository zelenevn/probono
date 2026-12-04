import { deviationBps, referenceRate, referenceUsdcPerHbarMicro, v1Pool } from './saucerswap.ts'

const pool = await v1Pool()
if (!pool) throw new Error('no V1 pair for WHBAR and USDC')
const { current_rate: rate, timestamp } = await referenceRate()
const reference = referenceUsdcPerHbarMicro(rate)
const poolPrice = (pool.usdc * 100_000_000n) / pool.tinybar

console.log(
  JSON.stringify(
    {
      pair: pool.pair,
      pairAddress: pool.pairAddress,
      lpToken: pool.lpToken,
      lpSupply: pool.lpSupply.toString(),
      reserves: { tinybar: pool.tinybar.toString(), microUsdc: pool.usdc.toString() },
      poolMicroUsdcPerHbar: poolPrice.toString(),
      referenceMicroUsdcPerHbar: reference.toString(),
      rate: { ...rate, mirrorTimestamp: timestamp },
      deviationBps: deviationBps(poolPrice, reference).toString(),
      poolAboveReference: poolPrice > reference,
    },
    null,
    2,
  ),
)
