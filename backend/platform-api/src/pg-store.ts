import type { Sql, TransactionSql } from 'postgres'
import {
  ALL_PER_HOUR,
  type ApplicationRecord,
  type ApplicationStore,
  type Decision,
  decided,
  HOUR_MS,
  nameTaken,
  PER_ACCOUNT_PER_HOUR,
  tooManyApplications,
  unknownApplication,
} from './application-store.ts'
import { type NonceBook, nonceReused, type SpentNonce } from './nonces.ts'
import type { Kind, UploadStore } from './upload-store.ts'

const APPLICATIONS_LOCK = 7_270_102
const PING_TIMEOUT_MS = 3_000

type ApplicationRow = {
  id: string
  role: ApplicationRecord['role']
  status: ApplicationRecord['status']
  ens_name: string
  label: string
  agent_account: string
  owner_account: string
  owner_key_on_agent_account: boolean
  form: string
  submitted_at: Date
  approved_at: Date | null
  name_issued_at: Date | null
  rejected_at: Date | null
  rejection_reason: string | null
  ens_transaction: string | null
  signed_with: ApplicationRecord['signedWith']
}

const columns = `id, role, status, ens_name, label, agent_account, owner_account,
  owner_key_on_agent_account, form, submitted_at, approved_at, name_issued_at, rejected_at,
  rejection_reason, ens_transaction, signed_with`

const selected = columns.replace('form,', 'form::text as form,')

const iso = (time: Date | null) => (time === null ? null : time.toISOString())

function fromRow(row: ApplicationRow): ApplicationRecord {
  return {
    id: row.id,
    role: row.role,
    status: row.status,
    ensName: row.ens_name,
    label: row.label,
    agentAccount: row.agent_account,
    ownerAccount: row.owner_account,
    ownerKeyOnAgentAccount: row.owner_key_on_agent_account,
    form: JSON.parse(row.form) as Record<string, string>,
    submittedAt: row.submitted_at.toISOString(),
    approvedAt: iso(row.approved_at),
    nameIssuedAt: iso(row.name_issued_at),
    rejectedAt: iso(row.rejected_at),
    rejectionReason: row.rejection_reason,
    ensTransaction: row.ens_transaction,
    signedWith: row.signed_with,
  }
}

async function spend(tx: TransactionSql, { nonce, keepUntil, now }: SpentNonce): Promise<void> {
  const kept = await tx`
    insert into spent_nonces (nonce, keep_until) values (${nonce}, ${new Date(keepUntil)})
    on conflict (nonce) do nothing
    returning nonce`
  if (kept.length === 0) throw nonceReused()
  await tx`
    delete from spent_nonces where nonce in (
      select nonce from spent_nonces
      where keep_until <= ${new Date(now)} and nonce <> ${nonce}
      for update skip locked
    )`
}

export class PgStore implements ApplicationStore, NonceBook, UploadStore {
  readonly #sql: Sql

  constructor(sql: Sql) {
    this.#sql = sql
  }

  async check(): Promise<void> {
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<never>((_, fail) => {
      timer = setTimeout(
        () => fail(new Error(`the database did not answer within ${PING_TIMEOUT_MS} ms`)),
        PING_TIMEOUT_MS,
      )
    })
    try {
      await Promise.race([this.#sql`select 1`, late])
    } finally {
      clearTimeout(timer)
    }
  }

  async seen(nonce: string): Promise<boolean> {
    const rows = await this.#sql`select 1 from spent_nonces where nonce = ${nonce}`
    return rows.length > 0
  }

  async all(): Promise<ApplicationRecord[]> {
    const rows = await this.#sql<ApplicationRow[]>`
      select ${this.#sql.unsafe(selected)} from applications order by seq`
    return rows.map(fromRow)
  }

  async ownedBy(account: string): Promise<ApplicationRecord[]> {
    const rows = await this.#sql<ApplicationRow[]>`
      select ${this.#sql.unsafe(selected)} from applications
      where owner_account = ${account} order by seq`
    return rows.map(fromRow)
  }

  async get(id: string): Promise<ApplicationRecord | null> {
    const [row] = await this.#sql<ApplicationRow[]>`
      select ${this.#sql.unsafe(selected)} from applications where id = ${id}`
    return row ? fromRow(row) : null
  }

  async add(record: ApplicationRecord, spent: SpentNonce): Promise<ApplicationRecord> {
    await this.#sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(${APPLICATIONS_LOCK}::bigint)`
      const [open] = await tx<{ id: string }[]>`
        select id from applications
        where ens_name = ${record.ensName} and status <> 'rejected'
        order by seq limit 1`
      if (open) throw nameTaken(open.id, record.ensName)
      const [counts] = await tx<{ total: number; mine: number }[]>`
        select count(*)::int as total,
          (count(*) filter (where owner_account = ${record.ownerAccount}))::int as mine
        from applications where submitted_at > ${new Date(spent.now - HOUR_MS)}`
      if ((counts?.mine ?? 0) >= PER_ACCOUNT_PER_HOUR || (counts?.total ?? 0) >= ALL_PER_HOUR) {
        throw tooManyApplications()
      }
      await spend(tx, spent)
      await tx`
        insert into applications (${tx.unsafe(columns)}) values (
          ${record.id}, ${record.role}, ${record.status}, ${record.ensName}, ${record.label},
          ${record.agentAccount}, ${record.ownerAccount}, ${record.ownerKeyOnAgentAccount},
          ${JSON.stringify(record.form)}::text::json, ${record.submittedAt}, ${record.approvedAt},
          ${record.nameIssuedAt}, ${record.rejectedAt}, ${record.rejectionReason},
          ${record.ensTransaction}, ${record.signedWith})`
    })
    return structuredClone(record)
  }

  decide(id: string, decision: Decision, now: number): Promise<ApplicationRecord> {
    return this.#sql.begin(async (tx) => {
      const [row] = await tx<ApplicationRow[]>`
        select ${tx.unsafe(selected)} from applications where id = ${id} for update`
      if (!row) throw unknownApplication(id)
      const record = fromRow(row)
      const next = decided(record, decision, now)
      await tx`
        update applications set
          status = ${next.status},
          approved_at = ${next.approvedAt},
          name_issued_at = ${next.nameIssuedAt},
          rejected_at = ${next.rejectedAt},
          rejection_reason = ${next.rejectionReason},
          ens_transaction = ${next.ensTransaction}
        where id = ${id} and status = ${record.status}`
      return next
    })
  }

  async write(kind: Kind, grantId: string, bytes: Uint8Array, spent?: SpentNonce): Promise<void> {
    const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    await this.#sql.begin(async (tx) => {
      if (spent) await spend(tx, spent)
      await tx`
        insert into uploads (kind, grant_id, bytes, updated_at)
        values (${kind}, ${grantId}, ${data}, now())
        on conflict (kind, grant_id)
        do update set bytes = excluded.bytes, updated_at = excluded.updated_at`
    })
  }

  async read(kind: Kind, grantId: string): Promise<Buffer | null> {
    const [row] = await this.#sql<{ bytes: Buffer }[]>`
      select bytes from uploads where kind = ${kind} and grant_id = ${grantId}`
    return row ? row.bytes : null
  }
}
