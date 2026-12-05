import { readTopic, type TopicMessage } from '@probono/shared'
import { readGrantLedger } from '@probono/tools'
import { type MirrorRecord, mirrorRecords } from './journal.ts'
import { type Env, getJson, mirrorUrl, need, signerUrl } from './stack.ts'
import type { Check } from './verify.ts'

export type TimelineEntry = {
  event: string
  consensusTimestamp: string | null
  at: string | null
  transactionId: string | null
  missing?: boolean
}

type ChunkInfo = {
  chunk_info?: {
    initial_transaction_id?: { account_id: string; transaction_valid_start: string }
  }
}

export function mirrorTxIdOf(account: string, validStart: string): string {
  const [seconds = '0', nanos = '0'] = validStart.split('.')
  return `${account}-${seconds}-${nanos.padEnd(9, '0')}`
}

export function isoOf(consensusTimestamp: string): string {
  const [seconds = '0', nanos = '0'] = consensusTimestamp.split('.')
  return new Date(
    Number(seconds) * 1000 + Math.floor(Number(nanos.padEnd(9, '0')) / 1e6),
  ).toISOString()
}

export function sortTimeline(entries: readonly TimelineEntry[]): TimelineEntry[] {
  const key = (timestamp: string) => {
    const [seconds = '0', nanos = '0'] = timestamp.split('.')
    return BigInt(seconds) * 1_000_000_000n + BigInt(nanos.padEnd(9, '0'))
  }
  const timed = entries.flatMap((entry) =>
    entry.consensusTimestamp === null ? [] : [{ entry, key: key(entry.consensusTimestamp) }],
  )
  const untimed = entries.filter((entry) => entry.consensusTimestamp === null)
  return [
    ...timed.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)).map(({ entry }) => entry),
    ...untimed,
  ]
}

export function timelineCheck(entries: readonly TimelineEntry[]): Check {
  const missing = entries.filter((entry) => entry.missing === true)
  return {
    name: 'every transaction on the timeline is on the Mirror Node',
    ok: missing.length === 0,
    detail:
      missing.length === 0
        ? `${entries.length} entries`
        : `not on the Mirror Node: ${missing.map((entry) => `${entry.transactionId} (${entry.event})`).join(', ')}`,
  }
}

async function messageTxId(topicId: string, entry: TopicMessage): Promise<string | null> {
  const answer = await getJson<ChunkInfo>(
    `${mirrorUrl}/api/v1/topics/${topicId}/messages/${entry.sequenceNumber}`,
  )
  const initial = answer.chunk_info?.initial_transaction_id
  if (!initial) return null
  return mirrorTxIdOf(initial.account_id, initial.transaction_valid_start)
}

export function entryFromRecords(
  event: string,
  transactionId: string,
  records: readonly MirrorRecord[],
): TimelineEntry {
  const parent = records.find((record) => record.nonce === 0)
  if (!parent) return { event, consensusTimestamp: null, at: null, transactionId, missing: true }
  const consensusTimestamp = parent.consensus_timestamp
  return { event, consensusTimestamp, at: isoOf(consensusTimestamp), transactionId, missing: false }
}

async function transactionEntry(event: string, transactionId: string): Promise<TimelineEntry> {
  const records = await mirrorRecords(transactionId).catch((): MirrorRecord[] => [])
  return entryFromRecords(event, transactionId, records)
}

export type TimelineScope = { grantId: string; donorAccount: string; requestSequence: number }

export async function buildTimeline(env: Env, scope: TimelineScope): Promise<TimelineEntry[]> {
  const topicId = need(env, 'REQUEST_FEED_TOPIC_ID')
  const feed = await readTopic({ topicId, fromSequence: scope.requestSequence })
  const entries: TimelineEntry[] = []
  const fromMessage = async (event: string, entry: TopicMessage) => {
    entries.push({
      event,
      consensusTimestamp: entry.consensusTimestamp,
      at: isoOf(entry.consensusTimestamp),
      transactionId: await messageTxId(topicId, entry),
    })
  }
  for (const entry of feed.messages) {
    const message = entry.message
    if (message.type === 'grant.request' && message.grantId === scope.grantId) {
      await fromMessage('grant.request published by the lab', entry)
    } else if (message.type === 'treasury.decision' && entry.payer === scope.donorAccount) {
      const outcome =
        message.verdict === 'approved'
          ? 'approved'
          : `rejected (${message.failedRule ?? 'no rule'})`
      await fromMessage(
        `treasury.decision ${message.decisionId}: ${message.action} ${message.amount} tinybar, ${outcome}`,
        entry,
      )
    } else if (message.type === 'treasury.swap' && entry.payer === scope.donorAccount) {
      entries.push(
        await transactionEntry(
          `swap on SaucerSwap: ${message.hbarIn} tinybar for ${message.usdcOut} micro-USDC`,
          message.txId,
        ),
      )
      await fromMessage(`treasury.swap for ${message.decisionId}`, entry)
    } else if (message.type === 'grant.funding' && message.grantId === scope.grantId) {
      entries.push(
        await transactionEntry(`gift of ${message.amount} micro-USDC to the grant`, message.txId),
      )
      await fromMessage(`grant.funding by ${message.donor}`, entry)
    } else if (message.type === 'grant.result' && message.grantId === scope.grantId) {
      await fromMessage('grant.result posted by the lab', entry)
    } else if (message.type === 'grant.closed' && message.grantId === scope.grantId) {
      for (const refund of message.refunds)
        entries.push(
          await transactionEntry(
            `refund of ${refund.amount} micro-USDC to ${refund.to}`,
            refund.txId,
          ),
        )
      await fromMessage(`grant.closed, spent ${message.spent} micro-USDC`, entry)
    }
  }
  const ledger = await readGrantLedger(signerUrl, scope.grantId)
  for (const [index, payment] of ledger.payments.entries()) {
    entries.push(
      await transactionEntry(
        `paid call ${index + 1} of ${ledger.payments.length}`,
        payment.transactionId,
      ),
    )
  }
  return sortTimeline(entries)
}
