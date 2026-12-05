import { PrivateKey } from '@hiero-ledger/sdk'
import { afterEach, describe, expect, it } from 'vitest'
import { CALL_LEASE_MS, CALLS_PER_MINUTE, type KeptCall } from '../../src/call-log.ts'
import type { PgStore } from '../../src/pg-store.ts'
import { pgStore } from '../../src/pg-store.ts'
import { LAB_ACCOUNT, LAB_NAME } from '../support/fakes.ts'
import { freshDatabase, migratedStore, type TestDatabase } from './support.ts'

let database: TestDatabase | undefined

afterEach(async () => {
  await database?.drop()
  database = undefined
})

const GRANT = 'grant-0000000000000001'
const start = Date.parse('2026-12-05T18:00:00.000Z')

async function withGrant(store: PgStore, grantId = GRANT): Promise<void> {
  const key = PrivateKey.generateED25519()
  const publicKeyHex = key.publicKey.toStringRaw()
  await store.grants.forAccount(LAB_ACCOUNT, async (grants) => {
    await grants.addPending(
      {
        publicKeyHex,
        labAccountId: LAB_ACCOUNT,
        labName: LAB_NAME,
        startedAt: '2026-12-05T18:00:00.000Z',
        grantId,
        accountId: '0.0.9001',
        transactionId: null,
      },
      key,
    )
    await grants.promote(publicKeyHex, {
      grantId,
      accountId: '0.0.9001',
      labAccountId: LAB_ACCOUNT,
      labName: LAB_NAME,
      transactionId: null,
      openedAt: '2026-12-05T18:00:00.000Z',
    })
  })
}

const kept: KeptCall = {
  callId: 'call-0000000000000001',
  providerName: 'gw.providers.probono.eth',
  model: 'm-1',
  prompt: 'Name the only even prime.',
  answer: 'Two.',
  amount: '10000',
  transactionId: '0.0.7162784-1796493278-801607583',
  outcome: 'answered',
  receipt: { status: 'missing', sequenceNumber: null, mismatches: [] },
  createdAt: '2026-12-05T17:54:44.620Z',
  receiptFrom: 7,
  reqHash: 'a'.repeat(64),
  resHash: 'b'.repeat(64),
  amountBasis: 'confirmed',
}

describe('call log', () => {
  it('keeps every call of a grant, oldest first, with its fields as they were', async () => {
    database = await freshDatabase()
    const { store } = await migratedStore(database)
    await withGrant(store)
    await withGrant(store, 'grant-0000000000000002')
    const unpaid: KeptCall = {
      ...kept,
      callId: 'call-0000000000000002',
      answer: null,
      amount: '0',
      outcome: 'payment_failed',
      receipt: {
        status: 'unchecked',
        sequenceNumber: null,
        mismatches: [],
        reason: 'mirror_error',
        detail: 'Mirror Node returned HTTP 503',
      },
      reqHash: null,
      resHash: null,
    }
    const { receiptFrom: _from, ...withoutFrom } = kept
    const third: KeptCall = {
      ...withoutFrom,
      callId: 'call-0000000000000003',
      amount: '340282366920938463463374607431768211456',
      reqHash: null,
      resHash: null,
    }
    await store.calls.append(GRANT, kept)
    await store.calls.append(GRANT, unpaid)
    await store.calls.append(GRANT, third)
    await store.calls.append('grant-0000000000000002', { ...kept, callId: 'call-other' })
    const listed = await store.calls.list(GRANT)
    expect(listed).toEqual([kept, unpaid, third])
    expect(JSON.stringify(listed[1]?.receipt)).toBe(JSON.stringify(unpaid.receipt))
    expect(Object.keys(listed[0] ?? {})).toEqual(Object.keys(kept))
    expect(await store.calls.list('grant-0000000000000009')).toEqual([])
  })

  it('replaces the receipt state of a call', async () => {
    database = await freshDatabase()
    const { store } = await migratedStore(database)
    await withGrant(store)
    await store.calls.append(GRANT, kept)
    await store.calls.append(GRANT, { ...kept, callId: 'call-0000000000000002' })
    const matched = {
      ...kept,
      receipt: { status: 'matched' as const, sequenceNumber: 4, mismatches: [] },
    }
    await store.calls.replace(GRANT, kept.callId, matched)
    const listed = await store.calls.list(GRANT)
    expect(
      listed.map((call) => [call.callId, call.receipt.status, call.receipt.sequenceNumber]),
    ).toEqual([
      ['call-0000000000000001', 'matched', 4],
      ['call-0000000000000002', 'missing', null],
    ])
  })

  it('refuses a second call with the same ID on a grant', async () => {
    database = await freshDatabase()
    const { store } = await migratedStore(database)
    await withGrant(store)
    await store.calls.append(GRANT, kept)
    await expect(store.calls.append(GRANT, kept)).rejects.toThrow()
  })
})

describe('started calls', () => {
  const started: KeptCall = {
    ...kept,
    callId: 'call-0000000000000005',
    answer: null,
    transactionId: '',
    outcome: 'payment_unknown',
    receipt: { status: 'unchecked', sequenceNumber: null, mismatches: [] },
    resHash: null,
    amountBasis: 'quoted',
  }

  it('shows a call started but never finished after a restart, at the quoted amount, lease or not', async () => {
    database = await freshDatabase()
    const { store, cipher } = await migratedStore(database)
    await withGrant(store)
    expect((await store.gate.enter(GRANT, start)).entered).toBe(true)
    await store.calls.start(GRANT, started)
    await store.calls.signed(GRANT, started.callId, kept.transactionId)
    const restarted = pgStore(database.open(), cipher)
    expect(await restarted.calls.list(GRANT)).toEqual([
      { ...started, transactionId: kept.transactionId },
    ])
  })

  it('replaces a started call when it is kept, and forgets only a started one', async () => {
    database = await freshDatabase()
    const { store } = await migratedStore(database)
    await withGrant(store)
    await store.calls.start(GRANT, started)
    await store.calls.append(GRANT, { ...kept, callId: started.callId, amountBasis: 'confirmed' })
    expect(await store.calls.list(GRANT)).toEqual([
      { ...kept, callId: started.callId, amountBasis: 'confirmed' },
    ])
    await store.calls.forget(GRANT, started.callId)
    await store.calls.signed(GRANT, started.callId, '0.0.1-1-1')
    expect((await store.calls.list(GRANT)).map((call) => call.transactionId)).toEqual([
      kept.transactionId,
    ])
    await store.calls.start(GRANT, { ...started, callId: 'call-0000000000000006' })
    await store.calls.forget(GRANT, 'call-0000000000000006')
    expect(await store.calls.list(GRANT)).toHaveLength(1)
    await expect(store.calls.start(GRANT, { ...started, callId: started.callId })).rejects.toThrow()
  })
})

describe('call gate', () => {
  it('lets one call in at a time per grant across two copies of the service', async () => {
    database = await freshDatabase()
    const { store } = await migratedStore(database)
    await withGrant(store)
    await withGrant(store, 'grant-0000000000000002')
    const other = pgStore(database.open(), (await migratedStore(database)).cipher)
    const gates = [store.gate, other.gate]
    const attempts = await Promise.all(
      Array.from({ length: 12 }, (_, at) => (gates[at % 2] ?? store.gate).enter(GRANT, start)),
    )
    const entered = attempts.filter((attempt) => attempt.entered)
    expect(entered).toHaveLength(1)
    expect(
      attempts.filter((attempt) => !attempt.entered && attempt.reason === 'busy'),
    ).toHaveLength(11)
    expect((await other.gate.enter('grant-0000000000000002', start)).entered).toBe(true)
    const [first] = entered
    if (!first?.entered) throw new Error('none entered')
    await first.leave()
    expect((await other.gate.enter(GRANT, start + 1)).entered).toBe(true)
  })

  it('frees a grant whose holder died once its lease runs out', async () => {
    database = await freshDatabase()
    const { store } = await migratedStore(database)
    await withGrant(store)
    expect((await store.gate.enter(GRANT, start)).entered).toBe(true)
    expect(await store.gate.enter(GRANT, start + CALL_LEASE_MS - 1)).toEqual({
      entered: false,
      reason: 'busy',
    })
    expect((await store.gate.enter(GRANT, start + CALL_LEASE_MS)).entered).toBe(true)
  })

  it(`admits ${CALLS_PER_MINUTE} calls a minute per grant across two copies racing`, async () => {
    database = await freshDatabase()
    const { store, cipher } = await migratedStore(database)
    await withGrant(store)
    const other = pgStore(database.open(), cipher)
    let entered = 0
    const worker = async (gate: PgStore['gate']) => {
      for (;;) {
        const attempt = await gate.enter(GRANT, start)
        if (attempt.entered) {
          entered += 1
          await attempt.leave()
          continue
        }
        if (attempt.reason === 'too_many') return
      }
    }
    await Promise.all([
      worker(store.gate),
      worker(other.gate),
      worker(store.gate),
      worker(other.gate),
    ])
    expect(entered).toBe(CALLS_PER_MINUTE)
    expect(await store.gate.enter(GRANT, start + 59_999)).toEqual({
      entered: false,
      reason: 'too_many',
    })
    expect((await store.gate.enter(GRANT, start + 60_000)).entered).toBe(true)
  })
})

describe('nonce book', () => {
  it('accepts a nonce once when many sign-ins race across two copies of the service', async () => {
    database = await freshDatabase()
    const { store, cipher } = await migratedStore(database)
    const other = pgStore(database.open(), cipher)
    const books = [store.nonces, other.nonces]
    const nonce = 'b7c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5'
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, at) =>
        (books[at % 2] ?? store.nonces).use(nonce, start + 300_000, start),
      ),
    )
    expect(results.filter(Boolean)).toHaveLength(1)
  })

  it('remembers a used nonce after a restart until it expires', async () => {
    database = await freshDatabase()
    const { store, cipher } = await migratedStore(database)
    const nonce = 'ffeeddccbbaa99887766554433221100'
    expect(await store.nonces.isUsed(nonce, start)).toBe(false)
    expect(await store.nonces.use(nonce, start + 300_000, start)).toBe(true)
    const restarted = pgStore(database.open(), cipher)
    expect(await restarted.nonces.isUsed(nonce, start + 1)).toBe(true)
    expect(await restarted.nonces.use(nonce, start + 300_000, start + 1)).toBe(false)
    expect(await restarted.nonces.isUsed(nonce, start + 300_000)).toBe(false)
    expect(await restarted.nonces.use(nonce, start + 900_000, start + 300_000)).toBe(true)
  })
})

describe('health', () => {
  it('answers whether the database answers', async () => {
    database = await freshDatabase()
    const { sql, store } = await migratedStore(database)
    expect(await store.healthy()).toBe(true)
    await sql.end({ timeout: 1 })
    expect(await store.healthy()).toBe(false)
  })
})
