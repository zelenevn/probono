import { setTimeout as sleep } from 'node:timers/promises'
import { config } from '@probono/shared'
import type { Balances } from './costs.ts'

const TIMEOUT_MS = 10_000

export async function fetchJson<T>(path: string): Promise<T> {
  const url = new URL(path, config.mirrorNodeUrl)
  const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) })
  if (!response.ok) throw new Error(`Mirror Node ${url.pathname} answered ${response.status}`)
  return (await response.json()) as T
}

export async function waitFor<T>(
  label: string,
  probe: () => Promise<T | undefined>,
  options: { timeoutMs: number; pollMs?: number },
): Promise<T> {
  const deadline = Date.now() + options.timeoutMs
  let lastError: unknown
  for (;;) {
    try {
      const value = await probe()
      if (value !== undefined) return value
    } catch (error) {
      lastError = error
    }
    if (Date.now() >= deadline) {
      const cause = lastError instanceof Error ? `; last error: ${lastError.message}` : ''
      throw new Error(`gave up waiting for ${label} after ${options.timeoutMs / 1000} s${cause}`)
    }
    await sleep(options.pollMs ?? 3_000)
  }
}

export async function balancesOf(accountId: string): Promise<Balances & { deleted: boolean }> {
  const account = await fetchJson<{ balance: { balance: number }; deleted: boolean }>(
    `/api/v1/accounts/${accountId}`,
  )
  const tokens = await fetchJson<{ tokens: { token_id: string; balance: number }[] }>(
    `/api/v1/accounts/${accountId}/tokens?token.id=${config.usdc.tokenId}`,
  )
  const usdc = tokens.tokens.find((token) => token.token_id === config.usdc.tokenId)
  return {
    hbar: BigInt(account.balance.balance),
    usdc: BigInt(usdc?.balance ?? 0),
    deleted: account.deleted,
  }
}

export type MirrorTransfer = { account: string; amount: number; token_id?: string }

export type MirrorTransaction = {
  transaction_id: string
  result: string
  consensus_timestamp: string
  memo_base64: string
  scheduled?: boolean
  token_transfers: MirrorTransfer[]
  transfers: MirrorTransfer[]
}

export async function transactionOf(transactionId: string): Promise<MirrorTransaction | undefined> {
  const url = new URL(`/api/v1/transactions/${transactionId}`, config.mirrorNodeUrl)
  const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) })
  if (response.status === 404) return undefined
  if (!response.ok) throw new Error(`Mirror Node ${url.pathname} answered ${response.status}`)
  const body = (await response.json()) as { transactions: MirrorTransaction[] }
  return body.transactions.find((entry) => entry.scheduled !== true)
}

export function waitForTransaction(transactionId: string, timeoutMs = 60_000) {
  return waitFor(`${transactionId} on the Mirror Node`, () => transactionOf(transactionId), {
    timeoutMs,
  })
}

export async function successfulTransaction(transactionId: string): Promise<MirrorTransaction> {
  const transaction = await waitForTransaction(transactionId)
  if (transaction.result !== 'SUCCESS') {
    throw new Error(`${transactionId} reached consensus as ${transaction.result}`)
  }
  return transaction
}

export function usdcCredit(transaction: MirrorTransaction, account: string): bigint {
  return transaction.token_transfers
    .filter((entry) => entry.token_id === config.usdc.tokenId && entry.account === account)
    .reduce((sum, entry) => sum + BigInt(entry.amount), 0n)
}

export function sameTransaction(a: string, b: string): boolean {
  const parts = (id: string) => {
    const match = /^(0\.0\.\d+)[-@](\d+)[-.](\d+)$/.exec(id)
    return match ? `${match[1]}-${BigInt(match[2] ?? 0)}-${BigInt(match[3] ?? 0)}` : id
  }
  return parts(a) === parts(b)
}
