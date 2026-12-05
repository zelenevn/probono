import { JsonFile } from './files.ts'
import { HttpError } from './http.ts'

export type Role = 'lab' | 'donor' | 'provider'
export type ApplicationStatus = 'submitted' | 'approved' | 'name_issued' | 'rejected'

export type ApplicationRecord = {
  id: string
  role: Role
  status: ApplicationStatus
  ensName: string
  label: string
  agentAccount: string
  ownerAccount: string
  ownerKeyOnAgentAccount: boolean
  form: Record<string, string>
  submittedAt: string
  approvedAt: string | null
  nameIssuedAt: string | null
  rejectedAt: string | null
  rejectionReason: string | null
  ensTransaction: string | null
  signedWith: 'wallet' | 'agent'
}

export type Decision =
  | { decision: 'approve' }
  | { decision: 'reject'; reason: string }
  | { decision: 'ens_transaction'; ensTransaction: string }
  | { decision: 'name_issued'; ensTransaction: string | null }

type Document = { applications: ApplicationRecord[] }

const moves: Record<Decision['decision'], { from: ApplicationStatus[]; to: ApplicationStatus }> = {
  approve: { from: ['submitted'], to: 'approved' },
  reject: { from: ['submitted', 'approved'], to: 'rejected' },
  ens_transaction: { from: ['approved'], to: 'approved' },
  name_issued: { from: ['approved'], to: 'name_issued' },
}

export class ApplicationStore {
  readonly #file: JsonFile<Document>

  constructor(path: string) {
    this.#file = new JsonFile<Document>(path, () => ({ applications: [] }))
  }

  async all(): Promise<ApplicationRecord[]> {
    return (await this.#file.read()).applications
  }

  async get(id: string): Promise<ApplicationRecord | null> {
    return (await this.all()).find((record) => record.id === id) ?? null
  }

  add(
    record: ApplicationRecord,
    admit: (existing: ApplicationRecord[]) => Promise<void> | void,
  ): Promise<ApplicationRecord> {
    return this.#file.update(async (document) => {
      await admit(document.applications)
      return { value: { applications: [...document.applications, record] }, result: record }
    })
  }

  decide(id: string, decision: Decision, now: number): Promise<ApplicationRecord> {
    return this.#file.update((document) => {
      const record = document.applications.find((candidate) => candidate.id === id)
      if (!record) throw new HttpError(404, 'unknown_application', `no application ${id}`)
      const move = moves[decision.decision]
      if (!move.from.includes(record.status)) {
        throw new HttpError(
          409,
          'invalid_transition',
          `application ${id} is ${record.status}; ${decision.decision} needs ${move.from.join(' or ')}`,
        )
      }
      const at = new Date(now).toISOString()
      record.status = move.to
      if (decision.decision === 'approve') record.approvedAt = at
      if (decision.decision === 'reject') {
        record.rejectedAt = at
        record.rejectionReason = decision.reason
      }
      if (decision.decision === 'ens_transaction') record.ensTransaction = decision.ensTransaction
      if (decision.decision === 'name_issued') {
        record.nameIssuedAt = at
        record.ensTransaction = decision.ensTransaction ?? record.ensTransaction
      }
      return { value: document, result: record }
    })
  }
}
