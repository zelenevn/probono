import { readTopic, type TopicMessage } from '@probono/shared'
import { readGrantLedger } from '@probono/tools'
import { mirrorRecords } from './journal.ts'
import { type Env, getJson, mirrorUrl, need, signerUrl } from './stack.ts'

export type TimelineEntry = {
  event: string
  consensusTimestamp: string
  at: string
  transactionId: string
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
  const key = (entry: TimelineEntry) => {
    const [seconds = '0', nanos = '0'] = entry.consensusTimestamp.split('.')
    return BigInt(seconds) * 1_000_000_000n + BigInt(nanos.padEnd(9, '0'))
  }
  return [...entries].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0))
}

async function messageTxId(topicId: string, entry: TopicMessage): Promise<string> {
  const answer = await getJson<ChunkInfo>(
    `${mirrorUrl}/api/v1/topics/${topicId}/messages/${entry.sequenceNumber}`,
  )
  const initial = answer.chunk_info?.initial_transaction_id
  if (!initial) return `message ${entry.sequenceNumber} of ${topicId}`
  return mirrorTxIdOf(initial.account_id, initial.transaction_valid_start)
}

async function transactionEntry(event: string, transactionId: string): Promise<TimelineEntry> {
  const records = await mirrorRecords(transactionId)
  const parent = records.find((record) => record.nonce === 0)
  const consensusTimestamp = parent?.consensus_timestamp ?? '0.0'
  return { event, consensusTimestamp, at: isoOf(consensusTimestamp), transactionId }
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
