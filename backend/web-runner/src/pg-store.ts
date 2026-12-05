import { randomUUID } from 'node:crypto'
import { ToolsError } from '@probono/tools'
import type { Sql } from 'postgres'
import {
  type AmountBasis,
  CALL_LEASE_MS,
  CALLS_PER_MINUTE,
  type CallGate,
  type CallLog,
  type KeptCall,
  MINUTE_MS,
  type ReceiptState,
} from './call-log.ts'
import { errorMessage, HttpError } from './errors.ts'
import type { AccountGrants, GrantIndex, GrantRecord, PendingGrant } from './grant-index.ts'
import type { KeyCipher } from './key-cipher.ts'
import type { NonceBook } from './sessions.ts'
import { keyedMutex, semaphore, WaitTimeout } from './waiting.ts'

const ACCOUNT_LOCK = 7_270_302
const HEALTH_TIMEOUT_MS = 2_000
export const ACCOUNT_WAIT_MS = 10_000
export const ACCOUNT_TASKS = 4
const LOCK_RETRY_MS = 100

export type PgStoreOptions = {
  logError?: (line: string) => void
  accountWaitMs?: number
  accountTasks?: number
  redact?: string[]
}

export type PgStore = {
  grants: GrantIndex
  calls: CallLog
  gate: CallGate
  nonces: NonceBook
  healthy(): Promise<boolean>
  checkEncryptionKey(): Promise<void>
}

type Row = Record<string, unknown>

const iso = (value: unknown): string => (value as Date).toISOString()
const text = (value: unknown): string | null => (value === null ? null : String(value))
const count = (value: unknown): number | null => (value === null ? null : Number(value))

function grantRecord(row: Row): GrantRecord {
  return {
    grantId: String(row.grant_id),
    accountId: String(row.account_id),
    labAccountId: String(row.lab_account_id),
    labName: String(row.lab_name),
    transactionId: text(row.transaction_id),
    openedAt: iso(row.opened_at),
  }
}

function pendingGrant(row: Row): PendingGrant {
  return {
    publicKeyHex: String(row.public_key_hex),
    labAccountId: String(row.lab_account_id),
    labName: String(row.lab_name),
    startedAt: iso(row.started_at),
    grantId: text(row.grant_id),
    accountId: text(row.account_id),
    transactionId: text(row.transaction_id),
  }
}

function receiptState(row: Row): ReceiptState {
  return {
    status: row.receipt_status as ReceiptState['status'],
    sequenceNumber: count(row.receipt_sequence),
    mismatches: [...(row.receipt_mismatches as string[])],
    ...(row.receipt_reason === null ? {} : { reason: String(row.receipt_reason) }),
    ...(row.receipt_detail === null ? {} : { detail: String(row.receipt_detail) }),
  }
}

function keptCall(row: Row): KeptCall {
  return {
    callId: String(row.call_id),
    providerName: String(row.provider_name),
    model: String(row.model),
    prompt: String(row.prompt),
    answer: text(row.answer),
    amount: String(row.amount),
    transactionId: String(row.transaction_id),
    outcome: String(row.outcome),
    receipt: receiptState(row),
    createdAt: iso(row.created_at),
    ...(row.receipt_from === null ? {} : { receiptFrom: Number(row.receipt_from) }),
    reqHash: text(row.req_hash),
    resHash: text(row.res_hash),
    amountBasis: row.amount_basis as AmountBasis,
  }
}

function accountGrants(sql: Sql, labAccountId: string, cipher: KeyCipher): AccountGrants {
  return {
    async grants() {
      const rows = await sql`
        select grant_id, account_id, lab_account_id, lab_name, transaction_id, opened_at
        from grants where lab_account_id = ${labAccountId} order by position`
      return rows.map(grantRecord)
    },
    async pending() {
      const rows = await sql`
        select public_key_hex, lab_account_id, lab_name, started_at, grant_id, account_id,
          transaction_id
        from pending_grants where lab_account_id = ${labAccountId} order by position`
      return rows.map(pendingGrant)
    },
    async addPending(entry, key) {
      const sealed = cipher.seal(entry.publicKeyHex, key)
      await sql`
        with stored as (
          insert into grant_keys (public_key_hex, key_nonce, key_ciphertext, key_tag)
          values (${entry.publicKeyHex}, ${sealed.nonce}, ${sealed.ciphertext}, ${sealed.tag})
          returning public_key_hex
        )
        insert into pending_grants (public_key_hex, lab_account_id, lab_name, started_at,
          grant_id, account_id, transaction_id)
        select public_key_hex, ${labAccountId}, ${entry.labName}, ${entry.startedAt}::timestamptz,
          ${entry.grantId}, ${entry.accountId}, ${entry.transactionId}
        from stored`
    },
    async updatePending(publicKeyHex, changes) {
      const rows = await sql`
        update pending_grants set
          grant_id = case when ${'grantId' in changes} then ${changes.grantId ?? null} else grant_id end,
          account_id = case when ${'accountId' in changes} then ${changes.accountId ?? null}
            else account_id end,
          transaction_id = case when ${'transactionId' in changes}
            then ${changes.transactionId ?? null} else transaction_id end
        where public_key_hex = ${publicKeyHex} and lab_account_id = ${labAccountId}
        returning public_key_hex`
      if (rows.length === 0) throw new Error(`no pending grant with public key ${publicKeyHex}`)
    },
    async dropPending(publicKeyHex, key) {
      if (key === 'keep') {
        await sql`
          delete from pending_grants
          where public_key_hex = ${publicKeyHex} and lab_account_id = ${labAccountId}`
        return
      }
      await sql`
        with dropped as (
          delete from pending_grants
          where public_key_hex = ${publicKeyHex} and lab_account_id = ${labAccountId}
          returning public_key_hex
        )
        delete from grant_keys where public_key_hex in (select public_key_hex from dropped)`
    },
    async promote(publicKeyHex, record) {
      const rows = await sql`
        with moved as (
          delete from pending_grants
          where public_key_hex = ${publicKeyHex} and lab_account_id = ${labAccountId}
          returning public_key_hex
        )
        insert into grants (grant_id, account_id, lab_account_id, lab_name, transaction_id,
          opened_at, public_key_hex)
        select ${record.grantId}, ${record.accountId}, ${record.labAccountId}, ${record.labName},
          ${record.transactionId}, ${record.openedAt}::timestamptz, public_key_hex
        from moved
        returning grant_id`
      if (rows.length === 0) throw new Error(`no pending grant with public key ${publicKeyHex}`)
    },
    async knownGrantIds() {
      const rows = await sql`
        select grant_id from grants
        union select grant_id from pending_grants where grant_id is not null`
      return new Set(rows.map((row) => String(row.grant_id)))
    },
  }
}

function accountBusy(labAccountId: string): HttpError {
  return new HttpError(
    503,
    'account_busy',
    `another request for ${labAccountId} is still running; try again in a few seconds`,
  )
}

function grantIndex(sql: Sql, cipher: KeyCipher, options: Required<PgStoreOptions>): GrantIndex {
  const perAccount = keyedMutex()
  const slots = semaphore(options.accountTasks)

  async function unlock(reserved: Sql, pid: unknown, labAccountId: string): Promise<void> {
    let released = false
    let reason = 'the lock was not held'
    try {
      const [row] = await reserved`
        select pg_advisory_unlock(${ACCOUNT_LOCK}::int, hashtext(${labAccountId})) as released`
      released = row?.released === true
    } catch (error) {
      reason = errorMessage(error)
    }
    if (released) return
    options.logError(
      `the account lock of ${labAccountId} could not be released (${reason}); its connection (backend ${String(pid)}) is closed so the lock cannot outlive the request`,
    )
    try {
      await sql`select pg_terminate_backend(${Number(pid)})`
    } catch (error) {
      options.logError(
        `backend ${String(pid)} holding the account lock of ${labAccountId} could not be closed: ${errorMessage(error)}`,
      )
    }
  }

  async function lockOn(reserved: Sql, labAccountId: string, deadline: number): Promise<unknown> {
    for (;;) {
      const [row] = await reserved`
        select pg_backend_pid() as pid,
          pg_try_advisory_lock(${ACCOUNT_LOCK}::int, hashtext(${labAccountId})) as locked`
      if (row?.locked === true) return row.pid
      if (Date.now() + LOCK_RETRY_MS > deadline) throw accountBusy(labAccountId)
      await new Promise((done) => setTimeout(done, LOCK_RETRY_MS))
    }
  }

  async function waitFor(
    acquire: () => Promise<() => void>,
    labAccountId: string,
  ): Promise<() => void> {
    try {
      return await acquire()
    } catch (error) {
      if (error instanceof WaitTimeout) throw accountBusy(labAccountId)
      throw error
    }
  }

  return {
    async forAccount(labAccountId, task) {
      const deadline = Date.now() + options.accountWaitMs
      const leaveAccount = await waitFor(
        () => perAccount.acquire(labAccountId, deadline),
        labAccountId,
      )
      try {
        const leaveSlot = await waitFor(() => slots.acquire(deadline), labAccountId)
        try {
          const reserved = await sql.reserve()
          try {
            const pid = await lockOn(reserved, labAccountId, deadline)
            try {
              return await task(accountGrants(reserved, labAccountId, cipher))
            } finally {
              await unlock(reserved, pid, labAccountId)
            }
          } finally {
            reserved.release()
          }
        } finally {
          leaveSlot()
        }
      } finally {
        leaveAccount()
      }
    },
    async find(grantId) {
      const [row] = await sql`
        select grant_id, account_id, lab_account_id, lab_name, transaction_id, opened_at
        from grants where grant_id = ${grantId}`
      return row ? grantRecord(row) : undefined
    },
    async loadKey(grantId) {
      const [row] = await sql`
        select g.grant_id, g.account_id, g.lab_account_id, k.public_key_hex, k.key_nonce,
          k.key_ciphertext, k.key_tag
        from grants g join grant_keys k on k.public_key_hex = g.public_key_hex
        where g.grant_id = ${grantId}`
      if (!row) throw new ToolsError('grant_unknown', `no key is stored for grant ${grantId}`)
      const privateKey = cipher.open(String(row.public_key_hex), {
        nonce: row.key_nonce as Buffer,
        ciphertext: row.key_ciphertext as Buffer,
        tag: row.key_tag as Buffer,
      })
      return {
        grantId,
        accountId: String(row.account_id),
        labAccountId: String(row.lab_account_id),
        privateKey,
      }
    },
  }
}

function callLog(sql: Sql): CallLog {
  function columns(grantId: string, call: KeptCall, state: 'started' | 'kept') {
    return {
      grant_id: grantId,
      call_id: call.callId,
      provider_name: call.providerName,
      model: call.model,
      prompt: call.prompt,
      answer: call.answer,
      amount: call.amount,
      transaction_id: call.transactionId,
      outcome: call.outcome,
      receipt_status: call.receipt.status,
      receipt_sequence: call.receipt.sequenceNumber,
      receipt_mismatches: sql.array(call.receipt.mismatches),
      receipt_reason: call.receipt.reason ?? null,
      receipt_detail: call.receipt.detail ?? null,
      created_at: call.createdAt,
      receipt_from: call.receiptFrom ?? null,
      req_hash: call.reqHash ?? null,
      res_hash: call.resHash ?? null,
      amount_basis: call.amountBasis ?? 'confirmed',
      state,
    }
  }
  const written = [
    'answer',
    'amount',
    'transaction_id',
    'outcome',
    'receipt_status',
    'receipt_sequence',
    'receipt_mismatches',
    'receipt_reason',
    'receipt_detail',
    'receipt_from',
    'req_hash',
    'res_hash',
    'amount_basis',
    'state',
  ]
  const fromExcluded = written.map((column) => `${column} = excluded.${column}`).join(', ')

  async function upsert(grantId: string, call: KeptCall, state: 'started' | 'kept') {
    const rows = await sql`
      insert into calls ${sql(columns(grantId, call, state))}
      on conflict (grant_id, call_id) do update set ${sql.unsafe(fromExcluded)}
      where calls.state = 'started'
      returning call_id`
    if (rows.length === 0)
      throw new Error(`call ${call.callId} of grant ${grantId} is already kept`)
  }

  return {
    async list(grantId) {
      const rows = await sql`
        select call_id, provider_name, model, prompt, answer, amount::text as amount,
          transaction_id, outcome, receipt_status, receipt_sequence, receipt_mismatches,
          receipt_reason, receipt_detail, created_at, receipt_from, req_hash, res_hash,
          amount_basis
        from calls where grant_id = ${grantId} order by position`
      return rows.map(keptCall)
    },
    start: (grantId, call) => upsert(grantId, call, 'started'),
    async signed(grantId, callId, transactionId) {
      await sql`
        update calls set transaction_id = ${transactionId}
        where grant_id = ${grantId} and call_id = ${callId} and state = 'started'`
    },
    async forget(grantId, callId) {
      await sql`
        delete from calls where grant_id = ${grantId} and call_id = ${callId} and state = 'started'`
    },
    append: (grantId, call) => upsert(grantId, call, 'kept'),
    async replace(grantId, callId, call) {
      const rows = await sql`
        update calls set
          answer = ${call.answer},
          amount = ${call.amount}::numeric,
          outcome = ${call.outcome},
          receipt_status = ${call.receipt.status},
          receipt_sequence = ${call.receipt.sequenceNumber},
          receipt_mismatches = ${sql.array(call.receipt.mismatches)},
          receipt_reason = ${call.receipt.reason ?? null},
          receipt_detail = ${call.receipt.detail ?? null}
        where grant_id = ${grantId} and call_id = ${callId}
        returning call_id`
      if (rows.length === 0) throw new Error(`no call ${callId} of grant ${grantId}`)
    },
  }
}

function callGate(sql: Sql): CallGate {
  return {
    async enter(grantId, at) {
      const holder = randomUUID()
      const outcome = await sql.begin(async (tx) => {
        const [grant] = await tx`
          select call_holder, call_held_until from grants where grant_id = ${grantId} for update`
        if (!grant) throw new Error(`no grant ${grantId} to call with`)
        if (grant.call_holder !== null && (grant.call_held_until as Date).getTime() > at) {
          return 'busy' as const
        }
        await tx`
          delete from call_admissions
          where grant_id = ${grantId} and admitted_at <= ${new Date(at - MINUTE_MS)}`
        const [recent] = await tx`
          select count(*)::int as count from call_admissions where grant_id = ${grantId}`
        if (Number(recent?.count) >= CALLS_PER_MINUTE) return 'too_many' as const
        await tx`insert into call_admissions (grant_id, admitted_at) values (${grantId}, ${new Date(at)})`
        await tx`
          update grants set call_holder = ${holder}, call_held_until = ${new Date(at + CALL_LEASE_MS)}
          where grant_id = ${grantId}`
        return 'entered' as const
      })
      if (outcome !== 'entered') return { entered: false, reason: outcome }
      return {
        entered: true,
        async leave() {
          await sql`
            update grants set call_holder = null, call_held_until = null
            where grant_id = ${grantId} and call_holder = ${holder}`
        },
      }
    },
  }
}

function nonceBook(sql: Sql): NonceBook {
  return {
    async isUsed(nonce, at) {
      const rows = await sql`
        select 1 from used_nonces where nonce = ${nonce} and expires_at > ${new Date(at)}`
      return rows.length > 0
    },
    async use(nonce, expiresAt, at) {
      await sql`delete from used_nonces where expires_at <= ${new Date(at)}`
      const rows = await sql`
        insert into used_nonces (nonce, expires_at) values (${nonce}, ${new Date(expiresAt)})
        on conflict (nonce) do update set expires_at = excluded.expires_at
        where used_nonces.expires_at <= ${new Date(at)}
        returning nonce`
      return rows.length > 0
    },
  }
}

export function pgStore(sql: Sql, cipher: KeyCipher, options: PgStoreOptions = {}): PgStore {
  const settled: Required<PgStoreOptions> = {
    logError: options.logError ?? ((line: string) => console.error(line)),
    accountWaitMs: options.accountWaitMs ?? ACCOUNT_WAIT_MS,
    accountTasks: options.accountTasks ?? ACCOUNT_TASKS,
    redact: options.redact ?? [],
  }
  const password = (sql.options as { pass?: unknown } | undefined)?.pass
  const secrets = [...settled.redact, ...(typeof password === 'string' ? [password] : [])]
    .filter((secret) => secret.length > 0)
    .sort((left, right) => right.length - left.length)
  const redacted = (text: string) =>
    secrets.reduce((line, secret) => line.split(secret).join('<redacted>'), text)
  let lastHealthy = true
  function noteHealth(healthy: boolean, reason: string): boolean {
    if (healthy !== lastHealthy) {
      settled.logError(
        healthy
          ? 'the database answers again'
          : `the database does not answer: ${redacted(reason)
              .replace(/[^\x20-\x7e]/g, '?')
              .slice(0, 300)}`,
      )
      lastHealthy = healthy
    }
    return healthy
  }
  return {
    grants: grantIndex(sql, cipher, settled),
    calls: callLog(sql),
    gate: callGate(sql),
    nonces: nonceBook(sql),
    async checkEncryptionKey() {
      const [row] = await sql`
        select public_key_hex, key_nonce, key_ciphertext, key_tag
        from grant_keys order by created_at limit 1`
      if (!row) return
      cipher.open(String(row.public_key_hex), {
        nonce: row.key_nonce as Buffer,
        ciphertext: row.key_ciphertext as Buffer,
        tag: row.key_tag as Buffer,
      })
    },
    async healthy() {
      let timer: NodeJS.Timeout | undefined
      const timeout = new Promise<string>((done) => {
        timer = setTimeout(
          () => done(`no answer within ${HEALTH_TIMEOUT_MS} ms`),
          HEALTH_TIMEOUT_MS,
        )
      })
      try {
        const outcome = await Promise.race([sql`select 1`.then(() => null), timeout])
        return noteHealth(outcome === null, outcome ?? '')
      } catch (error) {
        return noteHealth(false, errorMessage(error))
      } finally {
        clearTimeout(timer)
      }
    },
  }
}
