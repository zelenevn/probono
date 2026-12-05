import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AccountId, PrecheckStatusError, Status, TransactionId } from '@hiero-ledger/sdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type JournalEntry,
  readJournal,
  recorded,
  settlePending,
  usdcSent,
  writeJournal,
} from './journal.ts'

const PAYER = '0.0.8008'

const transfer = (transactionId: string) => ({
  transactionId,
  purpose: 'test transfer',
  from: PAYER,
  to: '0.0.9009',
  usdcUnits: '500000',
  tinybar: '0',
})

function onMirror(results: Record<string, string>) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request) => {
      const id = String(input).split('/').at(-1) ?? ''
      const result = results[id]
      if (!result) return new Response('{}', { status: 404 })
      return Response.json({ transactions: [{ result, nonce: 0 }] })
    }),
  )
}

let path: string

beforeEach(async () => {
  path = join(await mkdtemp(join(tmpdir(), 'probono-journal-')), 'transfers.json')
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('recorded', () => {
  it('writes the pending entry to disk before it sends', async () => {
    onMirror({ [`${PAYER}-1-000000001`]: 'SUCCESS' })
    let seen: JournalEntry[] = []
    await recorded(path, transfer(`${PAYER}-1-000000001`), async () => {
      seen = await readJournal(path)
    })
    expect(seen).toMatchObject([{ transactionId: `${PAYER}-1-000000001`, status: 'pending' }])
    expect(await readJournal(path)).toMatchObject([{ status: 'done', result: 'SUCCESS' }])
  })

  it('marks a send refused before consensus as failed, rethrows it, and lets the next call run', async () => {
    onMirror({ [`${PAYER}-2-000000002`]: 'SUCCESS' })
    const refusal = new PrecheckStatusError({
      status: Status.InsufficientPayerBalance,
      transactionId: TransactionId.generate(AccountId.fromString(PAYER)),
      nodeId: AccountId.fromString('0.0.3'),
      contractFunctionResult: null,
    })
    const thrown = await recorded(path, transfer(`${PAYER}-1-000000001`), async () => {
      throw refusal
    }).then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(thrown).toBeInstanceOf(Error)
    expect((thrown as Error).cause).toBe(refusal)
    expect(await readJournal(path)).toMatchObject([
      { status: 'failed', result: 'INSUFFICIENT_PAYER_BALANCE' },
    ])
    expect(usdcSent(await settlePending(path))).toBe(0n)
    const next = await recorded(path, transfer(`${PAYER}-2-000000002`), async () => 'sent')
    expect(next).toEqual({ value: 'sent', result: 'SUCCESS' })
    expect(usdcSent(await readJournal(path))).toBe(500_000n)
  })
})

describe('settlePending', () => {
  it('marks a pending entry failed once it is older than 180 s and the Mirror Node does not show it', async () => {
    onMirror({})
    const at = (secondsAgo: number) => new Date(Date.now() - secondsAgo * 1000).toISOString()
    await writeJournal(path, [
      { ...transfer(`${PAYER}-1-000000001`), status: 'pending', at: at(181) },
    ])
    const entries = await settlePending(path)
    expect(entries).toMatchObject([{ status: 'failed' }])
    expect(usdcSent(entries)).toBe(0n)
    expect(await readJournal(path)).toMatchObject([{ status: 'failed' }])
    await writeJournal(path, [
      { ...transfer(`${PAYER}-1-000000001`), status: 'pending', at: at(60) },
    ])
    await expect(settlePending(path)).rejects.toThrow(/still pending/)
  })
})
