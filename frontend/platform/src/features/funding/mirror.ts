import { z } from 'zod'
import { probono } from '../../integrations/probono'
import { decodeQuote, type ExchangeRate, encodeQuote, evmAddressOf, type SwapRoute } from './math'

// Mirror Node reads for the funding dialog: the wallet's balances and EVM address, whether a grant
// account already holds USDC, Hedera's exchange rate and the router's free quote.

export const mirrorUrl = (path: string) => `${probono.mirrorNodeUrl}${path}`

const int = z.union([z.number().int(), z.string().regex(/^-?\d+$/)]).transform((v) => BigInt(v))

const account = z.object({
  account: z.string(),
  balance: z.object({ balance: int }),
  evm_address: z
    .string()
    .regex(/^0x[0-9a-fA-F]{40}$/)
    .nullish(),
})
const tokens = z.object({ tokens: z.array(z.object({ token_id: z.string(), balance: int })) })
const exchangeRate = z.object({
  current_rate: z.object({
    cent_equivalent: z.number().int().positive(),
    hbar_equivalent: z.number().int().positive(),
  }),
})
const callResult = z.object({ result: z.string().regex(/^0x[0-9a-fA-F]*$/) })

async function mirror<T>(path: string, schema: z.ZodType<T>, init?: RequestInit): Promise<T> {
  let res: Response
  try {
    res = await fetch(mirrorUrl(path), {
      ...init,
      headers: { accept: 'application/json', ...init?.headers },
    })
  } catch (cause) {
    if (cause instanceof DOMException && cause.name === 'AbortError') throw cause
    throw new Error('The Hedera Mirror Node could not be reached.')
  }
  if (res.status === 404) throw new MirrorNotFound(path)
  if (!res.ok) throw new Error(`The Hedera Mirror Node answered ${res.status}.`)
  const parsed = schema.safeParse(await res.json().catch(() => null))
  if (!parsed.success) throw new Error('The Hedera Mirror Node sent an unexpected answer.')
  return parsed.data
}

export class MirrorNotFound extends Error {}

/** The token's balance on the account, or null when the account is not associated with it. */
async function tokenBalance(accountId: string, tokenId: string, signal?: AbortSignal) {
  const body = await mirror(`/api/v1/accounts/${accountId}/tokens?token.id=${tokenId}`, tokens, {
    signal,
  })
  return body.tokens.find((t) => t.token_id === tokenId)?.balance ?? null
}

export type WalletBalances = {
  tinybar: bigint
  usdc: bigint | null
  /** Where the router sends swapped USDC: the account's EVM alias, else its long-zero address. */
  evmAddress: `0x${string}`
}

export async function readWallet(
  accountId: string,
  usdcTokenId: string,
  signal?: AbortSignal,
): Promise<WalletBalances> {
  const [info, usdc] = await Promise.all([
    mirror(`/api/v1/accounts/${accountId}`, account, { signal }),
    tokenBalance(accountId, usdcTokenId, signal),
  ])
  const alias = info.evm_address
  const evmAddress =
    alias && !/^0x0{24}/.test(alias)
      ? (alias.toLowerCase() as `0x${string}`)
      : evmAddressOf(accountId)
  return { tinybar: info.balance.balance, usdc, evmAddress }
}

/** True when the grant account already holds USDC, so a transfer does not open it. */
export async function grantHoldsUsdc(
  grantAccount: string,
  usdcTokenId: string,
  signal?: AbortSignal,
) {
  return (await tokenBalance(grantAccount, usdcTokenId, signal)) !== null
}

export async function readExchangeRate(signal?: AbortSignal): Promise<ExchangeRate> {
  const body = await mirror('/api/v1/network/exchangerate', exchangeRate, { signal })
  return { cent: body.current_rate.cent_equivalent, hbar: body.current_rate.hbar_equivalent }
}

/** getAmountsOut on the SaucerSwap V1 router through the Mirror Node's free contracts/call. */
export async function quoteUsdcOut(
  tinybarIn: bigint,
  router: string,
  route: SwapRoute,
  signal?: AbortSignal,
): Promise<bigint> {
  const body = await mirror('/api/v1/contracts/call', callResult, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      block: 'latest',
      data: encodeQuote(tinybarIn, route),
      to: evmAddressOf(router),
      estimate: false,
    }),
    signal,
  })
  return decodeQuote(body.result as `0x${string}`, tinybarIn)
}
