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
])

export function evmAddress(entityId: string): string {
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
