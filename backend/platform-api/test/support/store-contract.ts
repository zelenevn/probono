import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ApplicationRecord, ApplicationStore } from '../../src/application-store.ts'
import { HttpError } from '../../src/http.ts'
import type { NonceBook, SpentNonce } from '../../src/nonces.ts'
import { MAX_UPLOAD_BYTES, type UploadStore } from '../../src/upload-store.ts'

export type Stores = {
  applications: ApplicationStore
  nonces: NonceBook
  uploads: UploadStore
  close: () => Promise<void>
}

const NOW = Date.parse('2026-12-05T10:01:00.000Z')
const HOUR = 60 * 60 * 1000
const TX = `0x${'ab'.repeat(32)}`

let counter = 0

export function nonce(): string {
  counter += 1
  return counter.toString(16).padStart(32, '0')
}

export function spent(value = nonce(), now = NOW): SpentNonce {
  return { nonce: value, keepUntil: now + 15 * 60 * 1000, now }
}

export function application(overrides: Partial<ApplicationRecord> = {}): ApplicationRecord {
  counter += 1
  const label = `lab-${counter}`
  return {
    id: `app-${counter.toString(16).padStart(16, '0')}`,
    role: 'lab',
    status: 'submitted',
    ensName: `${label}.labs.probono.eth`,
    label,
    agentAccount: '0.0.1002',
    ownerAccount: `0.0.${10_000 + counter}`,
    ownerKeyOnAgentAccount: false,
    form: { website: 'https://amr.example', label, agentAccount: '0.0.1002', labName: 'AMR' },
    submittedAt: new Date(NOW).toISOString(),
    approvedAt: null,
    nameIssuedAt: null,
    rejectedAt: null,
    rejectionReason: null,
    ensTransaction: null,
    signedWith: 'wallet',
    ...overrides,
  }
}

async function refusal(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  )
  if (error instanceof HttpError) return error.code
  return error === null ? 'accepted' : 'failed'
}

function tally(outcomes: string[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const outcome of outcomes) counts[outcome] = (counts[outcome] ?? 0) + 1
  return counts
}

export function describeStores(name: string, open: () => Promise<Stores>): void {
  describe(`${name}: applications`, () => {
    let stores: Stores

    beforeEach(async () => {
      stores = await open()
    })

    afterEach(async () => {
      await stores.close()
    })

    it('saves an application and reads it back exactly, in the order saved', async () => {
      const first = application({ form: { z: 'last', a: 'first', '': 'empty', u: 'ü\u0000' } })
      const second = application({ ownerAccount: first.ownerAccount, signedWith: 'agent' })
      const other = application()
      for (const record of [first, second, other]) {
        expect(await stores.applications.add(record, spent())).toEqual(record)
      }
      expect(await stores.applications.get(first.id)).toEqual(first)
      expect(JSON.stringify((await stores.applications.get(first.id))?.form)).toBe(
        JSON.stringify(first.form),
      )
      expect(await stores.applications.get('app-ffffffffffffffff')).toBeNull()
      expect(await stores.applications.all()).toEqual([first, second, other])
      expect(await stores.applications.ownedBy(first.ownerAccount)).toEqual([first, second])
      expect(await stores.applications.ownedBy('0.0.1')).toEqual([])
    })

    it('spends the nonce with the application and refuses it again', async () => {
      const used = nonce()
      expect(await stores.nonces.seen(used)).toBe(false)
      await stores.applications.add(application(), spent(used))
      expect(await stores.nonces.seen(used)).toBe(true)
      expect(await refusal(stores.applications.add(application(), spent(used)))).toBe(
        'nonce_reused',
      )
      expect(await stores.applications.all()).toHaveLength(1)
    })

    it('lets exactly one of two applications with the same nonce through at once', async () => {
      const used = nonce()
      const outcomes = await Promise.all(
        [application(), application()].map((record) =>
          refusal(stores.applications.add(record, spent(used))),
        ),
      )
      expect(tally(outcomes)).toEqual({ accepted: 1, nonce_reused: 1 })
      expect(await stores.applications.all()).toHaveLength(1)
    })

    it('leaves the nonce unspent when the save fails', async () => {
      const saved = application()
      await stores.applications.add(saved, spent())
      const used = nonce()
      const clash = application({ id: saved.id })
      expect(await refusal(stores.applications.add(clash, spent(used)))).toBe('failed')
      expect(await stores.nonces.seen(used)).toBe(false)
      expect(await stores.applications.add(application(), spent(used))).toBeTruthy()
    })

    it('refuses a name another application asks for until that one is rejected', async () => {
      const first = application()
      await stores.applications.add(first, spent())
      const again = () => application({ ensName: first.ensName, label: first.label })
      const taken = await stores.applications.add(again(), spent()).catch((error) => error)
      expect(taken).toBeInstanceOf(HttpError)
      expect(taken).toMatchObject({ status: 409, code: 'name_taken' })
      expect(taken.message).toBe(`application ${first.id} already asks for ${first.ensName}`)
      await stores.applications.decide(first.id, { decision: 'approve' }, NOW)
      expect(await refusal(stores.applications.add(again(), spent()))).toBe('name_taken')
      await stores.applications.decide(first.id, { decision: 'reject', reason: 'no' }, NOW)
      const second = again()
      await stores.applications.add(second, spent())
      await stores.applications.decide(second.id, { decision: 'approve' }, NOW)
      await stores.applications.decide(
        second.id,
        { decision: 'name_issued', ensTransaction: null },
        NOW,
      )
      expect(await refusal(stores.applications.add(again(), spent()))).toBe('name_taken')
    })

    it('lets exactly one of several applications for the same name through at once', async () => {
      const ensName = 'contested.labs.probono.eth'
      const outcomes = await Promise.all(
        Array.from({ length: 6 }, () =>
          refusal(stores.applications.add(application({ ensName }), spent())),
        ),
      )
      expect(tally(outcomes)).toEqual({ accepted: 1, name_taken: 5 })
    })

    it('accepts at most 5 from one account in an hour, even at once', async () => {
      const owner = '0.0.4444'
      await stores.applications.add(
        application({ ownerAccount: owner, submittedAt: new Date(NOW - HOUR).toISOString() }),
        spent(),
      )
      const outcomes = await Promise.all(
        Array.from({ length: 8 }, () =>
          refusal(stores.applications.add(application({ ownerAccount: owner }), spent())),
        ),
      )
      expect(tally(outcomes)).toEqual({ accepted: 5, too_many_applications: 3 })
      const late = application({ ownerAccount: owner })
      const error = await stores.applications.add(late, spent()).catch((caught) => caught)
      expect(error).toMatchObject({ status: 429, code: 'too_many_applications' })
      expect(await stores.applications.add(application(), spent())).toBeTruthy()
    })

    it('accepts at most 30 in all in an hour, even at once', async () => {
      const outcomes = await Promise.all(
        Array.from({ length: 36 }, () => refusal(stores.applications.add(application(), spent()))),
      )
      expect(tally(outcomes)).toEqual({ accepted: 30, too_many_applications: 6 })
      const later = NOW + HOUR
      const record = application({ submittedAt: new Date(later).toISOString() })
      expect(await stores.applications.add(record, spent(nonce(), later))).toEqual(record)
    })

    it('checks the name, then the limits, then the nonce', async () => {
      const owner = '0.0.5555'
      const used = nonce()
      const first = application({ ownerAccount: owner })
      await stores.applications.add(first, spent(used))
      for (let index = 0; index < 4; index += 1) {
        await stores.applications.add(application({ ownerAccount: owner }), spent())
      }
      const same = { ownerAccount: owner, ensName: first.ensName }
      expect(await refusal(stores.applications.add(application(same), spent(used)))).toBe(
        'name_taken',
      )
      const mine = { ownerAccount: owner }
      expect(await refusal(stores.applications.add(application(mine), spent(used)))).toBe(
        'too_many_applications',
      )
      expect(await refusal(stores.applications.add(application(), spent(used)))).toBe(
        'nonce_reused',
      )
    })
  })

  describe(`${name}: decisions`, () => {
    let stores: Stores

    beforeEach(async () => {
      stores = await open()
    })

    afterEach(async () => {
      await stores.close()
    })

    it('moves an application through approved to name_issued, keeping the saved hash', async () => {
      const record = application()
      await stores.applications.add(record, spent())
      const approved = await stores.applications.decide(record.id, { decision: 'approve' }, NOW)
      expect(approved).toEqual({
        ...record,
        status: 'approved',
        approvedAt: '2026-12-05T10:01:00.000Z',
      })
      const saved = await stores.applications.decide(
        record.id,
        { decision: 'ens_transaction', ensTransaction: TX },
        NOW + 1000,
      )
      expect(saved).toEqual({ ...approved, ensTransaction: TX })
      const issued = await stores.applications.decide(
        record.id,
        { decision: 'name_issued', ensTransaction: null },
        NOW + 2000,
      )
      expect(issued).toEqual({
        ...saved,
        status: 'name_issued',
        nameIssuedAt: '2026-12-05T10:01:02.000Z',
      })
      expect(await stores.applications.get(record.id)).toEqual(issued)
    })

    it('rejects with a reason and refuses any move the rules do not allow', async () => {
      const record = application()
      await stores.applications.add(record, spent())
      const tooEarly = await stores.applications
        .decide(record.id, { decision: 'name_issued', ensTransaction: TX }, NOW)
        .catch((error) => error)
      expect(tooEarly).toMatchObject({ status: 409, code: 'invalid_transition' })
      expect(tooEarly.message).toBe(
        `application ${record.id} is submitted; name_issued needs approved`,
      )
      const rejected = await stores.applications.decide(
        record.id,
        { decision: 'reject', reason: 'not a lab' },
        NOW,
      )
      expect(rejected).toMatchObject({
        status: 'rejected',
        rejectedAt: '2026-12-05T10:01:00.000Z',
        rejectionReason: 'not a lab',
      })
      for (const decision of [
        { decision: 'approve' as const },
        { decision: 'reject' as const, reason: 'again' },
        { decision: 'ens_transaction' as const, ensTransaction: TX },
      ]) {
        expect(await refusal(stores.applications.decide(record.id, decision, NOW))).toBe(
          'invalid_transition',
        )
      }
      expect(await stores.applications.get(record.id)).toEqual(rejected)
      const unknown = await stores.applications
        .decide('app-ffffffffffffffff', { decision: 'approve' }, NOW)
        .catch((error) => error)
      expect(unknown).toMatchObject({ status: 404, code: 'unknown_application' })
    })

    it('lets exactly one of two moves from the same state through at once', async () => {
      const record = application()
      await stores.applications.add(record, spent())
      const approvals = await Promise.all(
        [1, 2].map(() =>
          refusal(stores.applications.decide(record.id, { decision: 'approve' }, NOW)),
        ),
      )
      expect(tally(approvals)).toEqual({ accepted: 1, invalid_transition: 1 })
      const ends = await Promise.all([
        refusal(stores.applications.decide(record.id, { decision: 'reject', reason: 'r' }, NOW)),
        refusal(
          stores.applications.decide(
            record.id,
            { decision: 'name_issued', ensTransaction: TX },
            NOW,
          ),
        ),
      ])
      expect(tally(ends)).toEqual({ accepted: 1, invalid_transition: 1 })
      const final = await stores.applications.get(record.id)
      expect(['rejected', 'name_issued']).toContain(final?.status)
    })
  })

  describe(`${name}: uploads`, () => {
    let stores: Stores

    beforeEach(async () => {
      stores = await open()
    })

    afterEach(async () => {
      await stores.close()
    })

    it('keeps the exact bytes of each kind and grant, and replaces them on a new upload', async () => {
      const every = Uint8Array.from({ length: 512 }, (_, index) => index % 256)
      expect(await stores.uploads.read('spec', 'grant-1')).toBeNull()
      await stores.uploads.write('spec', 'grant-1', every)
      await stores.uploads.write('report', 'grant-1', Buffer.from('<h1>r</h1>'))
      expect(
        Buffer.compare(
          (await stores.uploads.read('spec', 'grant-1')) ?? Buffer.alloc(0),
          Buffer.from(every),
        ),
      ).toBe(0)
      expect((await stores.uploads.read('report', 'grant-1'))?.toString()).toBe('<h1>r</h1>')
      expect(await stores.uploads.read('spec', 'grant-2')).toBeNull()
      await stores.uploads.write('spec', 'grant-1', Buffer.from('second'))
      expect((await stores.uploads.read('spec', 'grant-1'))?.toString()).toBe('second')
      await stores.uploads.write('spec', 'grant-1', new Uint8Array(0))
      expect((await stores.uploads.read('spec', 'grant-1'))?.length).toBe(0)
    })

    it('keeps an upload of exactly 1 MB and refuses a larger one', async () => {
      const full = new Uint8Array(MAX_UPLOAD_BYTES).fill(7)
      await stores.uploads.write('report', 'grant-big', full)
      expect((await stores.uploads.read('report', 'grant-big'))?.length).toBe(MAX_UPLOAD_BYTES)
      const over = new Uint8Array(MAX_UPLOAD_BYTES + 1)
      expect(await refusal(stores.uploads.write('report', 'grant-big', over))).toBe('failed')
      expect((await stores.uploads.read('report', 'grant-big'))?.length).toBe(MAX_UPLOAD_BYTES)
    })

    it('spends a nonce with the upload, refuses it again, and keeps it when the save fails', async () => {
      const used = nonce()
      await stores.uploads.write('report', 'grant-1', Buffer.from('one'), spent(used))
      expect(await stores.nonces.seen(used)).toBe(true)
      expect(
        await refusal(stores.uploads.write('report', 'grant-1', Buffer.from('two'), spent(used))),
      ).toBe('nonce_reused')
      expect((await stores.uploads.read('report', 'grant-1'))?.toString()).toBe('one')
      const unspent = nonce()
      const over = new Uint8Array(MAX_UPLOAD_BYTES + 1)
      expect(await refusal(stores.uploads.write('report', 'grant-1', over, spent(unspent)))).toBe(
        'failed',
      )
      expect(await stores.nonces.seen(unspent)).toBe(false)
    })

    it('lets exactly one of an application and an upload with the same nonce through at once', async () => {
      const used = nonce()
      const outcomes = await Promise.all([
        refusal(stores.applications.add(application(), spent(used))),
        refusal(stores.uploads.write('spec', 'grant-1', Buffer.from('s'), spent(used))),
      ])
      expect(tally(outcomes)).toEqual({ accepted: 1, nonce_reused: 1 })
    })
  })
}
