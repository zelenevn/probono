import { Interface } from 'ethers'

export const MIRROR = 'https://testnet.mirrornode.hedera.com'

export const ids = {
  usdc: '0.0.429274',
  whbarToken: '0.0.15058',
  v1Factory: '0.0.9959',
  v1Router: '0.0.19264',
  v2Factory: '0.0.1197038',
  v2Router: '0.0.1414040',
  v2Quoter: '0.0.1390002',
} as const

export const feeTiers = [500, 1500, 3000, 10000] as const

export const abi = new Interface([
  'function getPool(address tokenA, address tokenB, uint24 fee) view returns (address)',
  'function getPair(address tokenA, address tokenB) view returns (address)',
  'function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)',
  'function quoteExactInput(bytes path, uint256 amountIn) returns (uint256 amountOut, uint160[] sqrtPriceX96AfterList, uint32[] initializedTicksCrossedList, uint256 gasEstimate)',
  'function exactInput((bytes path, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum) params) payable returns (uint256 amountOut)',
  'function refundETH() payable',
  'function multicall(bytes[] data) payable returns (bytes[] results)',
  'function addLiquidityETHNewPool(address token, uint amountTokenDesired, uint amountTokenMin, uint amountETHMin, address to, uint deadline) payable returns (uint amountToken, uint amountETH, uint liquidity)',
  'function removeLiquidityETH(address token, uint liquidity, uint amountTokenMin, uint amountETHMin, address to, uint deadline) returns (uint amountToken, uint amountETH)',
  'function swapExactETHForTokens(uint amountOutMin, address[] path, address to, uint deadline) payable returns (uint[] amounts)',
  'function swapExactTokensForETH(uint amountIn, uint amountOutMin, address[] path, address to, uint deadline) returns (uint[] amounts)',
  'function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)',
  'function token0() view returns (address)',
  'function lpToken() view returns (address)',
  'function totalSupply() view returns (uint256)',
  'function pairCreateFee() view returns (uint256)',
])

export async function view<T>(contract: string, name: string, args: readonly unknown[] = []): Promise<T> {
  const result = await mirrorCall(contract, abi.encodeFunctionData(name, args))
  return abi.decodeFunctionResult(name, result) as unknown as T
}

export async function v1Pair(): Promise<string | undefined> {
  const [pair] = await view<[string]>(ids.v1Factory, 'getPair', [evmAddress(ids.whbarToken), evmAddress(ids.usdc)])
  return BigInt(pair) === 0n ? undefined : pair
}

export async function contractIdOf(address: string): Promise<string> {
  const contract = await mirrorGet<{ contract_id?: string }>(`/api/v1/contracts/${address}`)
  if (!contract.contract_id) throw new Error(`no contract at ${address}`)
  return contract.contract_id
}

export type PoolState = { pair: string; pairAddress: string; lpToken: string; tinybar: bigint; usdc: bigint; lpSupply: bigint }

export async function v1Pool(): Promise<PoolState | undefined> {
  const pairAddress = await v1Pair()
  if (!pairAddress) return undefined
  const [token0] = await view<[string]>(pairAddress, 'token0')
  const [reserve0, reserve1] = await view<[bigint, bigint]>(pairAddress, 'getReserves')
  const [lpToken] = await view<[string]>(pairAddress, 'lpToken')
  const [lpSupply] = await view<[bigint]>(pairAddress, 'totalSupply')
  const usdcFirst = BigInt(token0) === BigInt(evmAddress(ids.usdc))
  return {
    pair: await contractIdOf(pairAddress),
    pairAddress,
    lpToken: entityFromEvm(lpToken),
    usdc: usdcFirst ? reserve0 : reserve1,
    tinybar: usdcFirst ? reserve1 : reserve0,
    lpSupply,
  }
}

export async function v1AmountOut(tinybarIn: bigint): Promise<bigint> {
  const path = [evmAddress(ids.whbarToken), evmAddress(ids.usdc)]
  const [amounts] = await view<[bigint[]]>(ids.v1Router, 'getAmountsOut', [tinybarIn, path])
  const out = amounts[amounts.length - 1]
  if (out === undefined) throw new Error('getAmountsOut returned no amounts')
  return out
}

export function microUsdcFor(tinybar: bigint, rate: ExchangeRate): bigint {
  return (tinybar * BigInt(rate.cent_equivalent)) / (BigInt(rate.hbar_equivalent) * 10_000n)
}

export function evmAddress(entityId: string): string {
  if (entityId.startsWith('0x')) return entityId
  const num = BigInt(entityId.split('.')[2] ?? '0')
  return `0x${num.toString(16).padStart(40, '0')}`
}

export function entityFromEvm(address: string): string {
  return `0.0.${BigInt(address)}`
}

export function v2Path(tokens: readonly string[], fees: readonly number[]): string {
  const parts = tokens.flatMap((token, index) => {
    const address = evmAddress(token).slice(2)
    const fee = fees[index]
    return fee === undefined ? [address] : [address, fee.toString(16).padStart(6, '0')]
  })
  return `0x${parts.join('')}`
}

export async function mirrorCall(to: string, data: string): Promise<string> {
  const response = await fetch(`${MIRROR}/api/v1/contracts/call`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ block: 'latest', data, to: evmAddress(to), estimate: false }),
    signal: AbortSignal.timeout(15_000),
  })
  const body = (await response.json()) as { result?: string; _status?: unknown }
  if (!response.ok || typeof body.result !== 'string') {
    throw new Error(`contracts/call ${to} ${response.status}: ${JSON.stringify(body).slice(0, 300)}`)
  }
  return body.result
}

export async function mirrorGet<T>(path: string): Promise<T> {
  const response = await fetch(`${MIRROR}${path}`, { signal: AbortSignal.timeout(15_000) })
  if (!response.ok) throw new Error(`GET ${path} ${response.status}`)
  return (await response.json()) as T
}

export type ExchangeRate = { cent_equivalent: number; hbar_equivalent: number; expiration_time: number }

export async function referenceRate(): Promise<{ current_rate: ExchangeRate; timestamp: string }> {
  return mirrorGet('/api/v1/network/exchangerate')
}

export function referenceUsdcPerHbarMicro(rate: ExchangeRate): bigint {
  return (BigInt(rate.cent_equivalent) * 10_000n) / BigInt(rate.hbar_equivalent)
}

export function deviationBps(quoted: bigint, reference: bigint): bigint {
  const difference = quoted > reference ? quoted - reference : reference - quoted
  return (difference * 10_000n) / reference
}
