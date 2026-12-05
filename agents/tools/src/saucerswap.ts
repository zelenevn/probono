import { config, MIRROR_NODE_TIMEOUT_MS } from '@probono/shared'
import { ToolsError } from './errors.ts'
import { fetchWithTimeout, RequestFailedError } from './http.ts'
import {
  integerAmount,
  isNotFoundBody,
  type MirrorOptions,
  mirrorGet,
  mirrorUrl,
} from './mirror.ts'
import { isRecord } from './patterns.ts'
import type { ReferenceRate } from './treasury-policy.ts'

export const saucerswapTestnet = {
  router: '0.0.19264',
  whbar: '0.0.15058',
  pair: '0.0.11735415',
} as const

export const SWAP_GAS = 400_000
export const SWAP_DEADLINE_SECONDS = 120

const selectors = {
  getAmountsOut: 'd06ca61f',
  getAmountsIn: '1f00ca74',
  swapExactETHForTokens: '7ff36ab5',
} as const

const WORD = 64
const AMOUNTS_PATH_OFFSET = 64n
const SWAP_PATH_OFFSET = 128n

function word(value: bigint): string {
  if (value < 0n || value >= 2n ** 256n) throw new RangeError(`${value} does not fit in a uint256`)
  return value.toString(16).padStart(WORD, '0')
}

function addressWord(address: string): string {
  const hex = address.replace(/^0x/, '').toLowerCase()
  if (!/^[0-9a-f]{40}$/.test(hex)) throw new RangeError(`${address} is not an EVM address`)
  return hex.padStart(WORD, '0')
}

export function evmAddressOf(entityId: string): string {
  const num = entityId.split('.')[2]
  if (!num || !/^[0-9]+$/.test(num)) throw new RangeError(`${entityId} is not an entity ID`)
  return `0x${BigInt(num).toString(16).padStart(40, '0')}`
}

function swapRoute(): string[] {
  return [evmAddressOf(saucerswapTestnet.whbar), evmAddressOf(config.usdc.tokenId)]
}

function pathWords(): string {
  const tokens = swapRoute()
  return word(BigInt(tokens.length)) + tokens.map(addressWord).join('')
}

export function encodeGetAmountsOut(tinybarIn: bigint): string {
  return `0x${selectors.getAmountsOut}${word(tinybarIn)}${word(AMOUNTS_PATH_OFFSET)}${pathWords()}`
}

export function encodeGetAmountsIn(usdcOut: bigint): string {
  return `0x${selectors.getAmountsIn}${word(usdcOut)}${word(AMOUNTS_PATH_OFFSET)}${pathWords()}`
}

export function encodeSwap(minOut: bigint, recipient: string, deadline: bigint): string {
  return `0x${selectors.swapExactETHForTokens}${word(minOut)}${word(SWAP_PATH_OFFSET)}${addressWord(recipient)}${word(deadline)}${pathWords()}`
}

export function decodeAmounts(result: string): bigint[] {
  const hex = result.replace(/^0x/, '')
  const at = (index: number) => {
    const slice = hex.slice(index * WORD, (index + 1) * WORD)
    if (slice.length !== WORD) throw new RangeError('the router answer is too short')
    return BigInt(`0x${slice}`)
  }
  const offset = Number(at(0) / 32n)
  const length = Number(at(offset))
  return Array.from({ length }, (_, index) => at(offset + 1 + index))
}

function quoteFailed(detail: string, cause?: unknown): ToolsError {
  return new ToolsError('swap_quote_failed', detail, { cause })
}

async function routerCall(data: string, options: MirrorOptions): Promise<bigint[]> {
  const url = mirrorUrl('/api/v1/contracts/call', options)
  let response: Response
  try {
    response = await fetchWithTimeout(
      url,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          block: 'latest',
          data,
          to: evmAddressOf(saucerswapTestnet.router),
          estimate: false,
        }),
      },
      options,
      MIRROR_NODE_TIMEOUT_MS,
    )
  } catch (error) {
    if (error instanceof RequestFailedError) throw quoteFailed(error.message, error)
    throw error
  }
  let body: unknown
  try {
    body = await response.json()
  } catch (error) {
    throw quoteFailed('the Mirror Node answered the quote with a body that is not JSON', error)
  }
  if (!response.ok || !isRecord(body) || typeof body.result !== 'string') {
    throw quoteFailed(
      `the router did not quote (HTTP ${response.status}): ${JSON.stringify(body).slice(0, 200)}`,
    )
  }
  try {
    return decodeAmounts(body.result)
  } catch (error) {
    throw quoteFailed('the router answered with something that is not a list of amounts', error)
  }
}

export async function quoteUsdcOut(
  tinybarIn: bigint,
  options: MirrorOptions = {},
): Promise<bigint> {
  if (tinybarIn <= 0n) throw new ToolsError('request_invalid', 'a quote needs an amount above 0')
  const amounts = await routerCall(encodeGetAmountsOut(tinybarIn), options)
  const out = amounts.at(-1)
  if (amounts.length !== 2 || amounts[0] !== tinybarIn || out === undefined) {
    throw quoteFailed('the router quoted another amount than the one asked for')
  }
  return out
}

export async function quoteHbarIn(usdcOut: bigint, options: MirrorOptions = {}): Promise<bigint> {
  if (usdcOut <= 0n) throw new ToolsError('request_invalid', 'a quote needs an amount above 0')
  const amounts = await routerCall(encodeGetAmountsIn(usdcOut), options)
  const hbarIn = amounts[0]
  if (amounts.length !== 2 || amounts[1] !== usdcOut || hbarIn === undefined) {
    throw quoteFailed('the router quoted another amount than the one asked for')
  }
  return hbarIn
}

async function readJson(
  path: string,
  options: MirrorOptions,
  what: string,
): Promise<Record<string, unknown>> {
  const { status, ok, body } = await mirrorGet(mirrorUrl(path, options), options)
  if (!ok || !isRecord(body)) {
    throw new ToolsError('mirror_error', `the Mirror Node returned HTTP ${status} for ${what}`)
  }
  return body
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

export async function readExchangeRate(options: MirrorOptions = {}): Promise<ReferenceRate> {
  const body = await readJson('/api/v1/network/exchangerate', options, 'the exchange rate')
  const rate = isRecord(body.current_rate) ? body.current_rate : {}
  const centEquivalent = rate.cent_equivalent
  const hbarEquivalent = rate.hbar_equivalent
  if (!positiveInteger(centEquivalent) || !positiveInteger(hbarEquivalent)) {
    throw new ToolsError('mirror_error', 'the Mirror Node exchange rate is malformed')
  }
  return { centEquivalent, hbarEquivalent }
}

export type AccountState = { tinybar: bigint; evmAddress: string }

export async function readAccountState(
  accountId: string,
  options: MirrorOptions = {},
): Promise<AccountState> {
  const body = await readJson(`/api/v1/accounts/${accountId}`, options, `account ${accountId}`)
  const tinybar = isRecord(body.balance) ? integerAmount(body.balance.balance) : undefined
  const evmAddress = typeof body.evm_address === 'string' ? body.evm_address : undefined
  if (tinybar === undefined || !evmAddress || !/^0x[0-9a-fA-F]{40}$/.test(evmAddress)) {
    throw new ToolsError('mirror_error', `the Mirror Node shows a malformed account ${accountId}`)
  }
  return { tinybar, evmAddress }
}

function unreadableRow(accountId: string): never {
  throw new ToolsError(
    'mirror_error',
    `the Mirror Node lists a router call of ${accountId} that cannot be read`,
  )
}

function swappedIn(result: unknown, accountId: string): bigint {
  if (!isRecord(result) || typeof result.function_parameters !== 'string') {
    return unreadableRow(accountId)
  }
  const failure = result.error_message
  if (failure !== null && failure !== undefined && typeof failure !== 'string') {
    return unreadableRow(accountId)
  }
  if (!result.function_parameters.startsWith(`0x${selectors.swapExactETHForTokens}`)) return 0n
  const amount = integerAmount(result.amount)
  if (amount === undefined || amount < 0n) return unreadableRow(accountId)
  return typeof failure === 'string' ? 0n : amount
}

export async function ledgerSwappedSince(
  accountId: string,
  sinceSeconds: number,
  options: MirrorOptions = {},
): Promise<bigint> {
  let next: string | null =
    `/api/v1/contracts/${saucerswapTestnet.router}/results?from=${accountId}&timestamp=gte:${sinceSeconds}&limit=100&order=asc`
  let total = 0n
  while (next) {
    const body = await readJson(next, options, `the router calls of ${accountId}`)
    if (!Array.isArray(body.results)) {
      throw new ToolsError('mirror_error', `the Mirror Node lists no router calls for ${accountId}`)
    }
    for (const result of body.results) total += swappedIn(result, accountId)
    next = isRecord(body.links) && typeof body.links.next === 'string' ? body.links.next : null
  }
  return total
}

export type SwapOutcome = { found: false } | { found: true; result: string; usdcOut: bigint }

type MirrorRecord = {
  transaction_id?: unknown
  nonce?: unknown
  scheduled?: unknown
  result?: unknown
  token_transfers?: unknown
}

function untrusted(transactionId: string, detail: string): never {
  throw new ToolsError('mirror_error', detail, { transactionId })
}

function isUsdcTo(transfer: unknown, accountId: string): transfer is Record<string, unknown> {
  return (
    isRecord(transfer) &&
    transfer.token_id === config.usdc.tokenId &&
    transfer.account === accountId
  )
}

function usdcCredited(records: MirrorRecord[], transactionId: string, accountId: string): bigint {
  let total = 0n
  let credited = false
  for (const record of records) {
    if (record.nonce !== 0 && record.result !== 'SUCCESS') continue
    if (!Array.isArray(record.token_transfers)) continue
    for (const transfer of record.token_transfers) {
      if (!isUsdcTo(transfer, accountId)) continue
      const amount = integerAmount(transfer.amount)
      if (amount === undefined) {
        untrusted(transactionId, 'the Mirror Node shows a USDC credit that cannot be read')
      }
      total += amount
      credited = true
    }
  }
  if (!credited) {
    untrusted(
      transactionId,
      `the Mirror Node shows the swap as SUCCESS with no USDC credit to ${accountId}`,
    )
  }
  return total
}

export async function lookupSwap(
  transactionId: string,
  accountId: string,
  minOut: bigint,
  options: MirrorOptions = {},
): Promise<SwapOutcome> {
  const url = mirrorUrl(`/api/v1/transactions/${encodeURIComponent(transactionId)}`, options)
  const { status, ok, body } = await mirrorGet(url, options, transactionId)
  if (status === 404) {
    if (isNotFoundBody(body)) return { found: false }
    return untrusted(transactionId, 'Mirror Node returned 404 without its not-found body')
  }
  if (!ok || !isRecord(body) || !Array.isArray(body.transactions)) {
    return untrusted(transactionId, `Mirror Node returned HTTP ${status} for the swap`)
  }
  const records = body.transactions.filter(
    (entry): entry is MirrorRecord =>
      isRecord(entry) && entry.transaction_id === transactionId && entry.scheduled === false,
  )
  const parent = records.find((entry) => entry.nonce === 0)
  if (!parent || typeof parent.result !== 'string') {
    return untrusted(transactionId, `Mirror Node did not return ${transactionId}`)
  }
  if (parent.result !== 'SUCCESS') return { found: true, result: parent.result, usdcOut: 0n }
  const usdcOut = usdcCredited(records, transactionId, accountId)
  if (usdcOut < minOut) {
    untrusted(
      transactionId,
      `the Mirror Node shows ${usdcOut} micro-USDC received, below the minimum of ${minOut}`,
    )
  }
  return { found: true, result: parent.result, usdcOut }
}
