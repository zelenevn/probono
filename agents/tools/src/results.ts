import type { GrantResult, TopicMessage, TopicRead, UsageReceipt } from '@probono/shared'
import { clockOf } from './clock.ts'
import { ToolsError } from './errors.ts'
import { loadGrantKey } from './grant-keys.ts'
import { type PostMessage, type Published, publish } from './publish.ts'
import { type CallRecord, loadCallRecord, type ReceiptCheck, saveCallRecord } from './records.ts'

export type ResultInput = { grantId: string; resultUri: string; resultHash: string }

export type ReceiptDeps = {
  recordsDir: string
  readReceipts: (fromSequence: number) => Promise<TopicRead>
  fromSequence?: number
  now?: () => number
}

type ReceiptEntry = TopicMessage & { message: UsageReceipt }

export async function postResult(
  input: ResultInput,
  deps: { keysDir: string; post: PostMessage },
): Promise<Published<GrantResult>> {
  await loadGrantKey(deps.keysDir, input.grantId)
  return publish({ v: 1, type: 'grant.result', ...input }, deps.post)
}

function receiptFor(entry: TopicMessage, transactionId: string): entry is ReceiptEntry {
  return entry.message.type === 'usage.receipt' && entry.message.txId === transactionId
}

function mismatchesOf(record: CallRecord, receipt: UsageReceipt): string[] {
  const compared: [string, string | null, string][] = [
    ['reqHash', record.reqHash, receipt.reqHash],
    ['resHash', record.resHash, receipt.resHash],
    ['amount', record.amount, receipt.amount],
  ]
  return compared.filter(([, mine, theirs]) => mine !== theirs).map(([field]) => field)
}

async function loadRecord(recordsDir: string, transactionId: string): Promise<CallRecord> {
  let record: CallRecord | null
  try {
    record = await loadCallRecord(recordsDir, transactionId)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new ToolsError('record_failed', `the call record of ${transactionId}: ${detail}`, {
      cause: error,
    })
  }
  if (!record) {
    throw new ToolsError('request_invalid', `no call record for ${transactionId} in ${recordsDir}`)
  }
  return record
}

function statusOf(found: ReceiptEntry | undefined, mismatches: string[], unread: number) {
  if (found) return mismatches.length === 0 ? 'matched' : 'mismatched'
  return unread > 0 ? 'unreadable' : 'missing'
}

function unreadNote(count: number): string[] {
  if (count === 0) return []
  return [`${count} ${count === 1 ? 'message' : 'messages'} on the log could not be read`]
}

export async function checkReceipt(
  transactionId: string,
  deps: ReceiptDeps,
): Promise<ReceiptCheck> {
  const record = await loadRecord(deps.recordsDir, transactionId)
  const log = await deps.readReceipts(deps.fromSequence ?? 1)
  const found = log.messages.find((entry) => receiptFor(entry, transactionId))
  const unread = found ? 0 : log.rejected.length
  const mismatches = found ? mismatchesOf(record, found.message) : unreadNote(unread)
  const check: ReceiptCheck = {
    status: statusOf(found, mismatches, unread),
    checkedAt: new Date(clockOf(deps).now()).toISOString(),
    sequenceNumber: found?.sequenceNumber ?? null,
    mismatches,
  }
  try {
    await saveCallRecord(deps.recordsDir, { ...record, receipt: check })
  } catch (error) {
    throw new ToolsError('record_failed', `the receipt check of ${transactionId} was not saved`, {
      cause: error,
    })
  }
  return check
}
