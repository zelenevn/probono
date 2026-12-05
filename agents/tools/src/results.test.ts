import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  config,
  type Message,
  reqHash,
  resHash,
  type TopicRead,
  type UsageReceipt,
} from '@probono/shared'
import { beforeEach, describe, expect, it } from 'vitest'
import { sampleRequest } from '../test/support/fixtures.ts'
import { GRANT_ID } from '../test/support/grant-payments.ts'
import { ToolsError } from './errors.ts'
import { assignGrantKey, createGrantKey } from './grant-keys.ts'
import { type CallRecord, saveCallRecord } from './records.ts'
import { checkReceipt, postResult } from './results.ts'

const TX = '0.0.7162784-1796375473-285836711'

let dir: string
let posted: Message[]

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'probono-results-'))
  posted = []
})

const post = async (message: Message) => {
  posted.push(message)
  return { txId: '0.0.4004-1796375000-000000003', sequenceNumber: 41 }
}

function record(overrides: Partial<CallRecord> = {}): CallRecord {
  return {
    transactionId: TX,
    outcome: 'answered',
    endpoint: 'http://node-1.test/v1/inference',
    request: sampleRequest,
    answer: '2',
    reqHash: reqHash(sampleRequest),
    resHash: resHash('2'),
    amount: '10000',
    asset: config.usdc.tokenId,
    payTo: '0.0.11718303',
    providerReason: null,
    mirrorError: null,
    paidAt: '2026-12-04T09:11:13.000Z',
    ...overrides,
  }
}

function receipt(overrides: Partial<UsageReceipt> = {}): UsageReceipt {
  return {
    v: 1,
    type: 'usage.receipt',
    grantId: GRANT_ID,
    provider: 'node-1.probono.eth',
    txId: TX,
    model: sampleRequest.model,
    modelHash: 'f6'.repeat(32),
    seed: sampleRequest.seed,
    tokensIn: 12,
    tokensOut: 3,
    amount: '10000',
    reqHash: reqHash(sampleRequest),
    resHash: resHash('2'),
    ...overrides,
  }
}

function receiptLog(...receipts: UsageReceipt[]): (fromSequence: number) => Promise<TopicRead> {
  return async (fromSequence) => ({
    messages: receipts.map((message, index) => ({
      sequenceNumber: fromSequence + index,
      consensusTimestamp: `179637548${index}.000000001`,
      payer: '0.0.11718303',
      message,
    })),
    rejected: [],
    nextSequence: fromSequence + receipts.length,
  })
}

async function storedReceipt() {
  const text = await readFile(join(dir, `${TX}.json`), 'utf8')
  return (JSON.parse(text) as CallRecord & { receipt?: unknown }).receipt
}

async function holdGrantKey(): Promise<string> {
  const keysDir = join(dir, 'keys')
  await assignGrantKey(keysDir, await createGrantKey(keysDir), {
    grantId: GRANT_ID,
    accountId: '0.0.5005',
    labAccountId: '0.0.4004',
  })
  return keysDir
}

const result = { grantId: GRANT_ID, resultUri: 'https://example.org/r.json' }

describe('postResult', () => {
  it('posts grant.result for a grant this lab holds', async () => {
    const keysDir = await holdGrantKey()
    const published = await postResult(
      { ...result, resultHash: 'e5'.repeat(32) },
      { keysDir, post },
    )
    expect(posted).toEqual([{ v: 1, type: 'grant.result', ...result, resultHash: 'e5'.repeat(32) }])
    expect(published.hashscanUrl).toContain('0.0.4004-1796375000-000000003')
  })

  it('refuses a grant this lab holds no key for', async () => {
    const run = postResult(
      { ...result, resultHash: 'e5'.repeat(32) },
      { keysDir: join(dir, 'keys'), post },
    )
    await expect(run).rejects.toMatchObject({ reason: 'grant_unknown' })
    expect(posted).toEqual([])
  })

  it('refuses a malformed hash with the shared reason', async () => {
    const keysDir = await holdGrantKey()
    const run = postResult({ ...result, resultHash: 'XYZ' }, { keysDir, post })
    await expect(run).rejects.toMatchObject({ reason: 'request_invalid' })
    expect(posted).toEqual([])
  })
})

describe('checkReceipt', () => {
  it('reports matched when hashes and amount agree, and writes it into the record', async () => {
    await saveCallRecord(dir, record())
    const checked = await checkReceipt(TX, { recordsDir: dir, readReceipts: receiptLog(receipt()) })
    expect(checked).toMatchObject({ status: 'matched', mismatches: [], sequenceNumber: 1 })
    expect(await storedReceipt()).toMatchObject({ status: 'matched', sequenceNumber: 1 })
  })

  it.each([
    ['reqHash', { reqHash: 'aa'.repeat(32) }],
    ['resHash', { resHash: 'bb'.repeat(32) }],
    ['amount', { amount: '10001' }],
  ])('reports mismatched with the %s that differs', async (field, change) => {
    await saveCallRecord(dir, record())
    const checked = await checkReceipt(TX, {
      recordsDir: dir,
      readReceipts: receiptLog(receipt(change)),
    })
    expect(checked.status).toBe('mismatched')
    expect(checked.mismatches).toEqual([field])
    expect(await storedReceipt()).toMatchObject({ status: 'mismatched', mismatches: [field] })
  })

  it('reports missing when no receipt names the transaction', async () => {
    await saveCallRecord(dir, record())
    const other = receipt({ txId: '0.0.7162784-1796375473-000000001' })
    const checked = await checkReceipt(TX, { recordsDir: dir, readReceipts: receiptLog(other) })
    expect(checked).toMatchObject({ status: 'missing', sequenceNumber: null })
    expect(await storedReceipt()).toMatchObject({ status: 'missing' })
  })

  it('reports unreadable when no receipt matches but the log held messages it could not read', async () => {
    await saveCallRecord(dir, record())
    const readReceipts = async () => ({
      messages: [],
      rejected: [
        {
          sequenceNumber: 7,
          consensusTimestamp: '1796375487.000000001',
          payer: '0.0.11718303',
          reason: 'schema_violation' as const,
          detail: 'bad',
        },
      ],
      nextSequence: 8,
    })
    const checked = await checkReceipt(TX, { recordsDir: dir, readReceipts })
    expect(checked).toMatchObject({ status: 'unreadable', sequenceNumber: null })
    expect(checked.mismatches).toEqual(['1 message on the log could not be read'])
    expect(await storedReceipt()).toMatchObject({ status: 'unreadable' })
  })

  it('refuses a call record that is not a complete record', async () => {
    await writeFile(join(dir, `${TX}.json`), JSON.stringify({ transactionId: TX, amount: '1' }))
    const error = await checkReceipt(TX, { recordsDir: dir, readReceipts: receiptLog() }).catch(
      (caught: unknown) => caught,
    )
    expect((error as ToolsError).reason).toBe('record_failed')
  })

  it('compares a paid call without an answer only on what it has', async () => {
    await saveCallRecord(
      dir,
      record({ outcome: 'paid_but_no_answer', answer: null, resHash: null }),
    )
    const checked = await checkReceipt(TX, { recordsDir: dir, readReceipts: receiptLog(receipt()) })
    expect(checked.status).toBe('mismatched')
    expect(checked.mismatches).toEqual(['resHash'])
  })

  it('refuses a transaction with no local call record', async () => {
    const error = await checkReceipt(TX, { recordsDir: dir, readReceipts: receiptLog() }).catch(
      (caught: unknown) => caught,
    )
    expect(error).toBeInstanceOf(ToolsError)
    expect((error as ToolsError).reason).toBe('request_invalid')
  })
})
