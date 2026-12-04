import { config } from './config.ts'
import type { Message } from './generated.ts'
import type { ReasonCode } from './reasons.ts'
import { entityIdPattern } from './txid.ts'
import { decodeMessage } from './validate.ts'

export class MirrorNodeError extends Error {
  override name = 'MirrorNodeError'
}

export type TopicMessage = {
  sequenceNumber: number
  consensusTimestamp: string
  payer: string
  message: Message
}

export type RejectedTopicMessage = {
  sequenceNumber: number
  consensusTimestamp: string
  payer: string
  reason: ReasonCode
  detail: string
}

export type TopicRead = {
  messages: TopicMessage[]
  rejected: RejectedTopicMessage[]
  nextSequence: number
}

export const MIRROR_NODE_TIMEOUT_MS = 10_000

export type MirrorRequestOptions = {
  fetch?: typeof fetch
  signal?: AbortSignal
  timeoutMs?: number
}

export type ReadTopicOptions = MirrorRequestOptions & {
  topicId: string
  fromSequence?: number
  mirrorNodeUrl?: string
  pageSize?: number
}

type MirrorEntry = {
  sequenceNumber: number
  consensusTimestamp: string
  payer: string
  bytes: Uint8Array
}

const MAX_PAGE_SIZE = 100
const consensusTimestamp = /^[0-9]{1,19}\.[0-9]{9}$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function decodeBase64(text: string): Uint8Array {
  try {
    return Uint8Array.from(atob(text), (char) => char.charCodeAt(0))
  } catch {
    throw new MirrorNodeError('message is not valid base64')
  }
}

function parseEntry(raw: unknown, topicId: string, expectedSequence: number): MirrorEntry {
  if (!isRecord(raw)) throw new MirrorNodeError('message entry is not an object')
  const { sequence_number, consensus_timestamp, payer_account_id, message, topic_id } = raw
  if (topic_id !== topicId) throw new MirrorNodeError(`entry belongs to topic ${String(topic_id)}`)
  if (sequence_number !== expectedSequence) {
    throw new MirrorNodeError(
      `expected sequence number ${expectedSequence}, got ${String(sequence_number)}`,
    )
  }
  if (typeof consensus_timestamp !== 'string' || !consensusTimestamp.test(consensus_timestamp)) {
    throw new MirrorNodeError(`malformed consensus_timestamp ${String(consensus_timestamp)}`)
  }
  if (typeof payer_account_id !== 'string' || !entityIdPattern.test(payer_account_id)) {
    throw new MirrorNodeError(`malformed payer_account_id ${String(payer_account_id)}`)
  }
  if (typeof message !== 'string') throw new MirrorNodeError('message is not a string')
  return {
    sequenceNumber: expectedSequence,
    consensusTimestamp: consensus_timestamp,
    payer: payer_account_id,
    bytes: decodeBase64(message),
  }
}

function parsePage(body: unknown): { entries: unknown[]; next: string | null } {
  if (!isRecord(body) || !Array.isArray(body.messages)) {
    throw new MirrorNodeError('response has no messages array')
  }
  const links = body.links
  if (!isRecord(links) || !(links.next === null || typeof links.next === 'string')) {
    throw new MirrorNodeError('response has no links.next')
  }
  return { entries: body.messages, next: links.next }
}

function nextPageUrl(next: string, base: URL, topicId: string): URL {
  const url = new URL(next, base)
  if (url.origin !== base.origin || url.pathname !== `/api/v1/topics/${topicId}/messages`) {
    throw new MirrorNodeError(`unexpected next link ${next}`)
  }
  return url
}

function checkTimeout(timeoutMs: number): void {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new RangeError(`timeoutMs must be a positive integer, got ${timeoutMs}`)
  }
}

export async function fetchMirror(
  url: URL | string,
  options: MirrorRequestOptions = {},
): Promise<Response> {
  const { fetch: fetchImpl = fetch, signal, timeoutMs = MIRROR_NODE_TIMEOUT_MS } = options
  checkTimeout(timeoutMs)
  const timeout = AbortSignal.timeout(timeoutMs)
  try {
    return await fetchImpl(url, {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { accept: 'application/json' },
    })
  } catch (error) {
    const outcome = timeout.aborted ? `timed out after ${timeoutMs} ms` : `failed: ${String(error)}`
    throw new MirrorNodeError(`request to ${url} ${outcome}`, { cause: error })
  }
}

async function fetchJson(url: URL, options: MirrorRequestOptions) {
  const response = await fetchMirror(url, options)
  if (!response.ok) throw new MirrorNodeError(`Mirror Node returned HTTP ${response.status}`)
  try {
    return (await response.json()) as unknown
  } catch (error) {
    throw new MirrorNodeError('Mirror Node returned a body that is not JSON', { cause: error })
  }
}

export async function readTopic(options: ReadTopicOptions): Promise<TopicRead> {
  const { topicId, fromSequence = 1, pageSize = MAX_PAGE_SIZE } = options
  const { fetch, signal, timeoutMs = MIRROR_NODE_TIMEOUT_MS } = options
  checkTimeout(timeoutMs)
  if (!entityIdPattern.test(topicId)) throw new RangeError(`not a topic id: ${topicId}`)
  if (!Number.isSafeInteger(fromSequence) || fromSequence < 1) {
    throw new RangeError(`fromSequence must be an integer of at least 1, got ${fromSequence}`)
  }
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
    throw new RangeError(`pageSize must be between 1 and ${MAX_PAGE_SIZE}, got ${pageSize}`)
  }
  const base = new URL(options.mirrorNodeUrl ?? config.mirrorNodeUrl)
  let url: URL | null = new URL(
    `/api/v1/topics/${topicId}/messages?sequencenumber=gte:${fromSequence}&order=asc&limit=${pageSize}`,
    base,
  )
  const result: TopicRead = { messages: [], rejected: [], nextSequence: fromSequence }

  while (url) {
    const { entries, next } = parsePage(await fetchJson(url, { fetch, signal, timeoutMs }))
    for (const raw of entries) {
      const { bytes, ...meta } = parseEntry(raw, topicId, result.nextSequence)
      const decoded = decodeMessage(bytes)
      if (decoded.ok) result.messages.push({ ...meta, message: decoded.message })
      else result.rejected.push({ ...meta, reason: decoded.reason, detail: decoded.detail })
      result.nextSequence += 1
    }
    url = next && entries.length > 0 ? nextPageUrl(next, base, topicId) : null
  }
  return result
}
