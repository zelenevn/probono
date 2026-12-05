import { PrivateKey } from '@hiero-ledger/sdk'
import { ToolsError } from '@probono/tools'
import { afterEach, describe, expect, it } from 'vitest'
import { HttpError } from '../../src/errors.ts'
import type { GrantRecord, PendingGrant } from '../../src/grant-index.ts'
import { createGrantDesk, MAX_OPEN_GRANTS_HERE } from '../../src/grants.ts'
import { KEY_ENCRYPTION_KEY_ENV } from '../../src/key-cipher.ts'
import { pgStore } from '../../src/pg-store.ts'
import { fakeNames, fakeSigner, LAB_ACCOUNT, LAB_NAME, POLICY_KEY_HEX } from '../support/fakes.ts'
import { freshDatabase, migratedStore, type TestDatabase, testCipher } from './support.ts'

let database: TestDatabase | undefined

afterEach(async () => {
  await database?.drop()
  database = undefined
})

function pendingFor(key: PrivateKey, labAccountId = LAB_ACCOUNT): PendingGrant {
  return {
    publicKeyHex: key.publicKey.toStringRaw(),
    labAccountId,
    labName: LAB_NAME,
    startedAt: '2026-12-05T18:00:00.000Z',
    grantId: null,
    accountId: null,
    transactionId: null,
  }
}

function recordOf(grantId: string, accountId = '0.0.9001'): GrantRecord {
  return {
    grantId,
    accountId,
    labAccountId: LAB_ACCOUNT,
    labName: LAB_NAME,
    transactionId: '0.0.2-1796388464-000000001',
    openedAt: '2026-12-05T18:00:00.000Z',
  }
}

const names = fakeNames({ [LAB_NAME]: { account: LAB_ACCOUNT, status: 'active' } })

function deskDeps(signer: ReturnType<typeof fakeSigner>) {
  return {
    signer,
    signerGrants: signer.grants,
    resolve: names,
    policyKeyHex: POLICY_KEY_HEX,
    mirror: { fetch: signer.mirrorFetch, sleep: async () => undefined },
    logError: () => undefined,
  }
}

describe('grant store', () => {
  it('keeps a pending grant with its key, promotes it, and opens the key again', async () => {
    database = await freshDatabase()
    const { store } = await migratedStore(database)
    const key = PrivateKey.generateED25519()
    const entry = pendingFor(key)
    await store.grants.forAccount(LAB_ACCOUNT, async (grants) => {
      await grants.addPending(entry, key)
      expect(await grants.pending()).toEqual([entry])
      await grants.updatePending(entry.publicKeyHex, { grantId: 'grant-0000000000000001' })
      expect(await grants.knownGrantIds()).toEqual(new Set(['grant-0000000000000001']))
      await grants.promote(entry.publicKeyHex, recordOf('grant-0000000000000001'))
      expect(await grants.pending()).toEqual([])
      expect(await grants.grants()).toEqual([recordOf('grant-0000000000000001')])
    })
    expect(await store.grants.find('grant-0000000000000001')).toEqual(
      recordOf('grant-0000000000000001'),
    )
    expect(await store.grants.find('grant-0000000000000009')).toBeUndefined()
    const loaded = await store.grants.loadKey('grant-0000000000000001')
    expect(loaded.privateKey.toStringDer()).toBe(key.toStringDer())
    expect([loaded.grantId, loaded.accountId, loaded.labAccountId]).toEqual([
      'grant-0000000000000001',
      '0.0.9001',
      LAB_ACCOUNT,
    ])
    await expect(store.grants.loadKey('grant-0000000000000009')).rejects.toBeInstanceOf(ToolsError)
  })

  it('never holds a key in clear in any table', async () => {
    database = await freshDatabase()
    const { sql, store } = await migratedStore(database)
    const keys = [PrivateKey.generateED25519(), PrivateKey.generateED25519()]
    const promoted = keys[0]?.publicKey.toStringRaw() ?? ''
    await store.grants.forAccount(LAB_ACCOUNT, async (grants) => {
      for (const key of keys) await grants.addPending(pendingFor(key), key)
      await grants.updatePending(promoted, { grantId: 'grant-0000000000000001' })
      await grants.promote(promoted, recordOf('grant-0000000000000001'))
    })
    const rows = await Promise.all(
      ['grant_keys', 'pending_grants', 'grants'].map((table) =>
        sql.unsafe(`select row_to_json(t)::text as row from ${table} t`),
      ),
    )
    const dump = rows
      .flat()
      .map((row) => String(row.row))
      .join('\n')
    const raw = await sql`select key_ciphertext, key_nonce, key_tag from grant_keys`
    const bytes = Buffer.concat(
      raw.flatMap((row) => [row.key_nonce, row.key_ciphertext, row.key_tag] as Buffer[]),
    )
    for (const key of keys) {
      expect(dump).toContain(key.publicKey.toStringRaw())
      expect(dump).not.toContain(key.toStringRaw())
      expect(dump).not.toContain(key.toStringDer())
      expect(bytes.includes(Buffer.from(key.toBytesRaw()))).toBe(false)
      expect(bytes.includes(Buffer.from(key.toBytesDer()))).toBe(false)
    }
  })

  it('refuses to open the keys with another encryption key, naming the setting', async () => {
    database = await freshDatabase()
    const { sql, store } = await migratedStore(database)
    const key = PrivateKey.generateED25519()
    await store.grants.forAccount(LAB_ACCOUNT, async (grants) => {
      await grants.addPending(pendingFor(key), key)
      await grants.updatePending(key.publicKey.toStringRaw(), { grantId: 'grant-0000000000000001' })
      await grants.promote(key.publicKey.toStringRaw(), recordOf('grant-0000000000000001'))
    })
    const other = pgStore(sql, testCipher())
    const failure = await other.grants
      .loadKey('grant-0000000000000001')
      .catch((error: unknown) => error)
    expect(String(failure)).toContain(KEY_ENCRYPTION_KEY_ENV)
    expect(String(failure)).not.toContain(key.toStringRaw())
  })

  it('drops a refused grant with its key, and keeps the key of a grant it gives up on', async () => {
    database = await freshDatabase()
    const { sql, store } = await migratedStore(database)
    const [refused, lost] = [PrivateKey.generateED25519(), PrivateKey.generateED25519()]
    await store.grants.forAccount(LAB_ACCOUNT, async (grants) => {
      await grants.addPending(pendingFor(refused), refused)
      await grants.addPending(pendingFor(lost), lost)
      await grants.dropPending(refused.publicKey.toStringRaw(), 'drop')
      await grants.dropPending(lost.publicKey.toStringRaw(), 'keep')
      expect(await grants.pending()).toEqual([])
    })
    const kept = await sql`select public_key_hex from grant_keys`
    expect(kept.map((row) => row.public_key_hex)).toEqual([lost.publicKey.toStringRaw()])
  })

  it('stores a pending record and its key together or not at all', async () => {
    database = await freshDatabase()
    const { sql, store } = await migratedStore(database)
    const key = PrivateKey.generateED25519()
    await store.grants.forAccount(LAB_ACCOUNT, async (grants) => {
      await grants.addPending(pendingFor(key), key)
      await expect(grants.addPending(pendingFor(key), key)).rejects.toThrow()
    })
    expect(await sql`select count(*)::int as count from grant_keys`).toEqual([{ count: 1 }])
    expect(await sql`select count(*)::int as count from pending_grants`).toEqual([{ count: 1 }])
  })

  it('settles a pending grant whose signer call had an unknown outcome, after a restart', async () => {
    database = await freshDatabase()
    const cipher = testCipher()
    const first = await migratedStore(database, cipher)
    const signer = fakeSigner()
    const original = signer.openGrant.bind(signer)
    let reachable = true
    signer.openGrant = async (labGrantKey, labAccountId) => {
      await original(labGrantKey, labAccountId)
      throw new ToolsError('signer_unreachable', 'POST /grants: request timed out')
    }
    const mirrorFetch: typeof fetch = async (input, init) =>
      reachable ? signer.mirrorFetch(input, init) : new Response('down', { status: 503 })
    const before = createGrantDesk({
      ...deskDeps(signer),
      mirror: { fetch: mirrorFetch, sleep: async () => undefined },
      index: first.store.grants,
    })
    reachable = false
    await expect(before.open(LAB_ACCOUNT, { labName: LAB_NAME })).rejects.toThrow('timed out')
    expect((await before.list(LAB_ACCOUNT)).grants.map((grant) => grant.status)).toEqual([
      'pending',
    ])
    await first.sql.end({ timeout: 1 })
    reachable = true
    signer.openGrant = original
    const restarted = pgStore(database.open(), cipher)
    const after = createGrantDesk({ ...deskDeps(signer), index: restarted.grants })
    const [settled] = (await after.list(LAB_ACCOUNT)).grants
    expect(settled).toMatchObject({
      grantId: 'grant-0000000000000001',
      accountId: '0.0.9001',
      status: 'open',
      transactionId: null,
    })
    const key = await restarted.grants.loadKey('grant-0000000000000001')
    expect(key.privateKey.publicKey.toStringRaw()).toBe(signer.opened[0]?.labGrantKey)
    const check = database.open()
    expect(await check`select count(*)::int as count from pending_grants`).toEqual([{ count: 0 }])
  })

  it(`holds the limit of ${MAX_OPEN_GRANTS_HERE} open or pending grants across two copies of the service`, async () => {
    database = await freshDatabase()
    const cipher = testCipher()
    const one = await migratedStore(database, cipher)
    const two = pgStore(database.open(), cipher)
    const signer = fakeSigner()
    const original = signer.openGrant.bind(signer)
    signer.openGrant = async (labGrantKey, labAccountId) => {
      await new Promise((done) => setTimeout(done, 20))
      return original(labGrantKey, labAccountId)
    }
    const desks = [
      createGrantDesk({ ...deskDeps(signer), index: one.store.grants }),
      createGrantDesk({ ...deskDeps(signer), index: two.grants }),
    ]
    const outcomes = await Promise.all(
      Array.from({ length: 8 }, (_, at) =>
        (desks[at % 2] ?? desks[0])?.open(LAB_ACCOUNT, { labName: LAB_NAME }).then(
          () => 'opened',
          (error: { code?: string }) => error.code ?? String(error),
        ),
      ),
    )
    expect(outcomes.filter((outcome) => outcome === 'opened')).toHaveLength(MAX_OPEN_GRANTS_HERE)
    expect(outcomes.filter((outcome) => outcome === 'too_many_open_grants')).toHaveLength(
      8 - MAX_OPEN_GRANTS_HERE,
    )
    expect(signer.opened).toHaveLength(MAX_OPEN_GRANTS_HERE)
    expect(await one.sql`select count(*)::int as count from grants`).toEqual([
      { count: MAX_OPEN_GRANTS_HERE },
    ])
  })

  it('has the key stored before the signer is asked, so an account that exists never loses it', async () => {
    database = await freshDatabase()
    const { sql, store } = await migratedStore(database)
    const signer = fakeSigner()
    const original = signer.openGrant.bind(signer)
    const seen: string[][] = []
    signer.openGrant = async (labGrantKey, labAccountId) => {
      const stored = await sql`select public_key_hex from grant_keys`
      seen.push(stored.map((row) => String(row.public_key_hex)))
      await original(labGrantKey, labAccountId)
      throw new ToolsError('signer_unreachable', 'POST /grants: connection reset')
    }
    const desk = createGrantDesk({ ...deskDeps(signer), index: store.grants })
    await expect(desk.open(LAB_ACCOUNT, { labName: LAB_NAME })).rejects.toThrow('reset')
    expect(seen).toEqual([[signer.opened[0]?.labGrantKey]])
    expect([...signer.accountKeys.keys()]).toEqual(['0.0.9001'])
    const rows = await sql`select public_key_hex, grant_id from pending_grants`
    expect(rows.map((row) => [row.public_key_hex, row.grant_id])).toEqual([
      [signer.opened[0]?.labGrantKey, null],
    ])
  })

  it('checks at start that the stored keys open with the configured encryption key', async () => {
    database = await freshDatabase()
    const { sql, store } = await migratedStore(database)
    await store.checkEncryptionKey()
    const key = PrivateKey.generateED25519()
    await store.grants.forAccount(LAB_ACCOUNT, (grants) => grants.addPending(pendingFor(key), key))
    await store.checkEncryptionKey()
    const failure = await pgStore(sql, testCipher())
      .checkEncryptionKey()
      .catch((error: unknown) => error)
    expect(String(failure)).toContain(KEY_ENCRYPTION_KEY_ENV)
  })

  it('releases the account lock for another copy when the task throws', async () => {
    database = await freshDatabase()
    const { store, cipher } = await migratedStore(database)
    const other = pgStore(database.open(), cipher, { accountWaitMs: 500 })
    await expect(
      store.grants.forAccount(LAB_ACCOUNT, async () => {
        throw new Error('task failed')
      }),
    ).rejects.toThrow('task failed')
    expect(await other.grants.forAccount(LAB_ACCOUNT, async () => 'ran')).toBe('ran')
  })

  it('answers 503 account_busy when another copy holds the account past the wait', async () => {
    database = await freshDatabase()
    const { store, cipher } = await migratedStore(database)
    const other = pgStore(database.open(), cipher, { accountWaitMs: 300 })
    let release: () => void = () => undefined
    const held = store.grants.forAccount(
      LAB_ACCOUNT,
      () => new Promise<void>((done) => (release = done)),
    )
    await new Promise((done) => setTimeout(done, 50))
    const failure = await other.grants
      .forAccount(LAB_ACCOUNT, async () => 'ran')
      .catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(HttpError)
    expect([(failure as HttpError).status, (failure as HttpError).code]).toEqual([
      503,
      'account_busy',
    ])
    release()
    await held
    expect(await other.grants.forAccount(LAB_ACCOUNT, async () => 'ran')).toBe('ran')
  })

  it('keeps the pool usable under many concurrent account requests', async () => {
    database = await freshDatabase()
    const { sql, store } = await migratedStore(database)
    let running = 0
    let most = 0
    const requests = Array.from({ length: 40 }, (_, at) =>
      store.grants.forAccount(`0.0.${7000 + (at % 25)}`, async (grants) => {
        running += 1
        most = Math.max(most, running)
        await grants.pending()
        await new Promise((done) => setTimeout(done, 40))
        running -= 1
        return 'ran'
      }),
    )
    await new Promise((done) => setTimeout(done, 20))
    const started = Date.now()
    const [answer] = await sql`select 1 as one`
    expect(answer).toEqual({ one: 1 })
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(await store.calls.list('grant-0000000000000009')).toEqual([])
    expect(await Promise.all(requests)).toEqual(Array(40).fill('ran'))
    expect(most).toBeLessThanOrEqual(4)
  })

  it('serializes requests of one account in the process without a connection each', async () => {
    database = await freshDatabase()
    const { store } = await migratedStore(database)
    let running = 0
    let most = 0
    await Promise.all(
      Array.from({ length: 10 }, () =>
        store.grants.forAccount(LAB_ACCOUNT, async () => {
          running += 1
          most = Math.max(most, running)
          await new Promise((done) => setTimeout(done, 10))
          running -= 1
        }),
      ),
    )
    expect(most).toBe(1)
  })

  it('sets the statement, lock and idle-in-transaction timeouts on its connections', async () => {
    database = await freshDatabase()
    const { sql } = await migratedStore(database)
    const [row] = await sql`
      select current_setting('statement_timeout') as statement,
        current_setting('lock_timeout') as lock,
        current_setting('idle_in_transaction_session_timeout') as idle`
    expect(row).toEqual({ statement: '15s', lock: '5s', idle: '30s' })
  })

  it('logs a lock it could not release and closes that connection instead of pooling it', async () => {
    database = await freshDatabase()
    const { cipher } = await migratedStore(database)
    const lines: string[] = []
    const sql = database.open()
    const store = pgStore(sql, cipher, { logError: (line) => lines.push(line) })
    const admin = database.open()
    await store.grants.forAccount(LAB_ACCOUNT, async () => {
      const [holder] = await admin`
        select pid from pg_locks where locktype = 'advisory' and classid = 7270302`
      await admin`select pg_terminate_backend(${holder?.pid as number})`
    })
    expect(lines.join('\n')).toContain(`the account lock of ${LAB_ACCOUNT} could not be released`)
    expect(await store.grants.forAccount(LAB_ACCOUNT, async () => 'ran')).toBe('ran')
    expect(
      await admin`select count(*)::int as count from pg_locks where locktype = 'advisory'`,
    ).toEqual([{ count: 0 }])
  })
})
