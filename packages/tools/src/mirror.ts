import { config, MIRROR_NODE_TIMEOUT_MS } from '@probono/shared'
import { ToolsError } from './errors.ts'
import { fetchWithTimeout, type HttpOptions, RequestFailedError } from './http.ts'

export type ExpectedCredit = { payTo: string; asset: string; amount: bigint }

export type PaymentStatus = { found: false } | { found: true; result: string }

export type MirrorOptions = HttpOptions & { mirrorNodeUrl?: string }

type MirrorTransaction = {
  transaction_id?: unknown
  nonce?: unknown
  scheduled?: unknown
  result?: unknown
  token_transfers?: unknown
}

function mirrorError(detail: string, transactionId: string, cause?: unknown): ToolsError {
  return new ToolsError('mirror_error', detail, { transactionId, cause })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const integerText = /^-?(0|[1-9][0-9]*)$/

function integerAmount(value: unknown): bigint | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value)
  if (typeof value === 'string' && integerText.test(value)) return BigInt(value)
  return undefined
}

export function isNotFoundBody(body: unknown): boolean {
  if (!isRecord(body) || !isRecord(body._status)) return false
  const { messages } = body._status
  return (
    Array.isArray(messages) &&
    messages.length > 0 &&
    messages.every((entry) => isRecord(entry) && entry.message === 'Not found')
  )
}

function creditsPayee(transaction: MirrorTransaction, expected: ExpectedCredit): boolean {
  if (!Array.isArray(transaction.token_transfers)) return false
  return transaction.token_transfers.some(
    (transfer) =>
      isRecord(transfer) &&
      transfer.token_id === expected.asset &&
      transfer.account === expected.payTo &&
      integerAmount(transfer.amount) === expected.amount,
  )
}

async function readBody(response: Response, transactionId: string): Promise<unknown> {
  try {
    return await response.json()
  } catch (error) {
    throw mirrorError('Mirror Node returned a body that is not JSON', transactionId, error)
  }
}

export async function lookupPayment(
  transactionId: string,
  expected: ExpectedCredit,
  options: MirrorOptions = {},
): Promise<PaymentStatus> {
  const base = options.mirrorNodeUrl ?? config.mirrorNodeUrl
  const url = new URL(`/api/v1/transactions/${encodeURIComponent(transactionId)}`, base)
  let response: Response
  try {
    response = await fetchWithTimeout(
      url,
      { headers: { accept: 'application/json' } },
      options,
      MIRROR_NODE_TIMEOUT_MS,
    )
  } catch (error) {
    if (error instanceof RequestFailedError) throw mirrorError(error.message, transactionId, error)
    throw error
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel()
    throw mirrorError(`Mirror Node redirected with HTTP ${response.status}`, transactionId)
  }
  const body = await readBody(response, transactionId)
  if (response.status === 404) {
    if (isNotFoundBody(body)) return { found: false }
    throw mirrorError('Mirror Node returned 404 without its not-found body', transactionId)
  }
  if (!response.ok) throw mirrorError(`Mirror Node returned HTTP ${response.status}`, transactionId)
  if (!isRecord(body) || !Array.isArray(body.transactions)) {
    throw mirrorError('Mirror Node response has no transactions array', transactionId)
  }
  const parent = (body.transactions as MirrorTransaction[]).find(
    (entry) =>
      isRecord(entry) &&
      entry.transaction_id === transactionId &&
      entry.nonce === 0 &&
      entry.scheduled === false,
  )
  if (!parent) throw mirrorError(`Mirror Node did not return ${transactionId}`, transactionId)
  if (typeof parent.result !== 'string') {
    throw mirrorError('Mirror Node transaction has no result', transactionId)
  }
  if (parent.result === 'SUCCESS' && !creditsPayee(parent, expected)) {
    throw mirrorError(
      `transaction does not credit ${expected.amount} of ${expected.asset} to ${expected.payTo}`,
      transactionId,
    )
  }
  return { found: true, result: parent.result }
}
