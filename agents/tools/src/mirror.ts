import {
  config,
  MIRROR_NODE_TIMEOUT_MS,
  MirrorNodeError,
  readTopic,
  type TopicRead,
} from '@probono/shared'
import { clockOf, type Sleep } from './clock.ts'
import { ToolsError } from './errors.ts'
import { fetchWithTimeout, type HttpOptions, RequestFailedError } from './http.ts'
import { isRecord } from './patterns.ts'

export type ExpectedCredit = { payTo: string; asset: string; amount: bigint }

export type PaymentStatus = { found: false } | { found: true; result: string }

export type MirrorOptions = HttpOptions & {
  mirrorNodeUrl?: string
  mirrorTries?: number
  sleep?: Sleep
}

export const MIRROR_TRIES = 3
export const MIRROR_RETRY_MS = 1_000

type MirrorTransaction = {
  transaction_id?: unknown
  nonce?: unknown
  scheduled?: unknown
  result?: unknown
  token_transfers?: unknown
}

export type MirrorAnswer = { status: number; ok: boolean; body: unknown }

function mirrorError(detail: string, transactionId?: string, cause?: unknown): ToolsError {
  return new ToolsError('mirror_error', detail, { transactionId, cause })
}

export function mirrorUrl(path: string, options: MirrorOptions): URL {
  return new URL(path, options.mirrorNodeUrl ?? config.mirrorNodeUrl)
}

function triedText(message: string, tries: number): string {
  return tries > 1 ? `${message}, ${tries} tries` : message
}

async function withMirrorTries<T>(
  read: () => Promise<T>,
  failedTransport: (error: unknown) => string | undefined,
  options: MirrorOptions,
  transactionId?: string,
): Promise<T> {
  const tries = options.mirrorTries ?? 1
  const { sleep } = clockOf(options)
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await read()
    } catch (error) {
      const failure = failedTransport(error)
      if (failure === undefined) throw error
      if (attempt >= tries) throw mirrorError(triedText(failure, attempt), transactionId, error)
      await sleep(MIRROR_RETRY_MS)
    }
  }
}

export function mirrorFetch(
  url: URL | string,
  init: RequestInit,
  options: MirrorOptions,
  transactionId?: string,
): Promise<Response> {
  return withMirrorTries(
    () => fetchWithTimeout(url, init, options, MIRROR_NODE_TIMEOUT_MS),
    (error) => (error instanceof RequestFailedError ? error.message : undefined),
    options,
    transactionId,
  )
}

export async function mirrorGet(
  url: URL,
  options: MirrorOptions,
  transactionId?: string,
): Promise<MirrorAnswer> {
  const response = await mirrorFetch(
    url,
    { headers: { accept: 'application/json' } },
    options,
    transactionId,
  )
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel()
    throw mirrorError(
      `Mirror Node redirected with HTTP ${response.status} for ${url}`,
      transactionId,
    )
  }
  try {
    return { status: response.status, ok: response.ok, body: await response.json() }
  } catch (error) {
    throw mirrorError(
      `Mirror Node returned a body that is not JSON for ${url}`,
      transactionId,
      error,
    )
  }
}

class TransportFailure extends Error {
  override name = 'TransportFailure'
}

function failingAsTransport(fetchImpl: typeof fetch): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    try {
      return await fetchImpl(input, init)
    } catch (error) {
      throw new TransportFailure(String(error), { cause: error })
    }
  }) as typeof fetch
}

export type TopicReader = (fromSequence: number) => Promise<TopicRead>

export function mirrorTopicReader(topicId: string, options: MirrorOptions = {}): TopicReader {
  const fetch = failingAsTransport(options.fetch ?? globalThis.fetch)
  return async (fromSequence) => {
    const what = `topic ${topicId} from sequence ${fromSequence}`
    try {
      return await withMirrorTries(
        () =>
          readTopic({
            topicId,
            fromSequence,
            fetch,
            ...(options.mirrorNodeUrl ? { mirrorNodeUrl: options.mirrorNodeUrl } : {}),
            ...(options.signal ? { signal: options.signal } : {}),
            ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
          }),
        (error) =>
          error instanceof MirrorNodeError &&
          error.cause instanceof TransportFailure &&
          !options.signal?.aborted
            ? `reading ${what}: ${error.message}`
            : undefined,
        options,
      )
    } catch (error) {
      if (error instanceof MirrorNodeError) throw mirrorError(`reading ${what}: ${error.message}`)
      throw error
    }
  }
}

export function sharingReads(read: TopicReader): TopicReader {
  const inFlight = new Map<number, Promise<TopicRead>>()
  return (fromSequence) => {
    const pending = inFlight.get(fromSequence)
    if (pending) return pending
    const started = read(fromSequence).finally(() => inFlight.delete(fromSequence))
    inFlight.set(fromSequence, started)
    return started
  }
}

const integerText = /^-?(0|[1-9][0-9]*)$/

export function integerAmount(value: unknown): bigint | undefined {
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

export async function lookupPayment(
  transactionId: string,
  expected: ExpectedCredit,
  options: MirrorOptions = {},
): Promise<PaymentStatus> {
  const url = mirrorUrl(`/api/v1/transactions/${encodeURIComponent(transactionId)}`, options)
  const { status, ok, body } = await mirrorGet(url, options, transactionId)
  if (status === 404) {
    if (isNotFoundBody(body)) return { found: false }
    throw mirrorError('Mirror Node returned 404 without its not-found body', transactionId)
  }
  if (!ok) throw mirrorError(`Mirror Node returned HTTP ${status}`, transactionId)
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
