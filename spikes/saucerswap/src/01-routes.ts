import { abi, entityFromEvm, evmAddress, feeTiers, ids, mirrorCall } from './saucerswap.ts'

const ZERO = '0x0000000000000000000000000000000000000000'
const whbar = evmAddress(ids.whbarToken)
const usdc = evmAddress(ids.usdc)

for (const fee of feeTiers) {
  const result = await mirrorCall(ids.v2Factory, abi.encodeFunctionData('getPool', [whbar, usdc, fee]))
  const [pool] = abi.decodeFunctionResult('getPool', result) as unknown as [string]
  console.log(`v2 WHBAR/USDC fee ${fee}: ${pool === ZERO ? 'none' : entityFromEvm(pool)}`)
}

const pairResult = await mirrorCall(ids.v1Factory, abi.encodeFunctionData('getPair', [whbar, usdc]))
const [pair] = abi.decodeFunctionResult('getPair', pairResult) as unknown as [string]
console.log(`v1 WHBAR/USDC pair: ${pair === ZERO ? 'none' : entityFromEvm(pair)}`)
