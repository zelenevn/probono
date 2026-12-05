import { HttpError } from './http.ts'
import type { SpentNonce } from './nonces.ts'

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

export type ApplicationStore = {
  all(): Promise<ApplicationRecord[]>
  ownedBy(account: string): Promise<ApplicationRecord[]>
  get(id: string): Promise<ApplicationRecord | null>
  add(record: ApplicationRecord, spent: SpentNonce): Promise<ApplicationRecord>
  decide(id: string, decision: Decision, now: number): Promise<ApplicationRecord>
}

export const HOUR_MS = 60 * 60 * 1000
export const PER_ACCOUNT_PER_HOUR = 5
export const ALL_PER_HOUR = 30

const moves: Record<Decision['decision'], { from: ApplicationStatus[]; to: ApplicationStatus }> = {
  approve: { from: ['submitted'], to: 'approved' },
  reject: { from: ['submitted', 'approved'], to: 'rejected' },
  ens_transaction: { from: ['approved'], to: 'approved' },
  name_issued: { from: ['approved'], to: 'name_issued' },
}

export function nameTaken(openId: string, ensName: string): HttpError {
  return new HttpError(409, 'name_taken', `application ${openId} already asks for ${ensName}`)
}

export function tooManyApplications(): HttpError {
  return new HttpError(
    429,
    'too_many_applications',
    `at most ${PER_ACCOUNT_PER_HOUR} applications from one account and ${ALL_PER_HOUR} in all in an hour`,
  )
}

export function unknownApplication(id: string): HttpError {
  return new HttpError(404, 'unknown_application', `no application ${id}`)
}

export function decided(
  record: ApplicationRecord,
  decision: Decision,
  now: number,
): ApplicationRecord {
  const move = moves[decision.decision]
  if (!move.from.includes(record.status)) {
    throw new HttpError(
      409,
      'invalid_transition',
      `application ${record.id} is ${record.status}; ${decision.decision} needs ${move.from.join(' or ')}`,
    )
  }
  const at = new Date(now).toISOString()
  const next: ApplicationRecord = { ...record, status: move.to }
  if (decision.decision === 'approve') next.approvedAt = at
  if (decision.decision === 'reject') {
    next.rejectedAt = at
    next.rejectionReason = decision.reason
  }
  if (decision.decision === 'ens_transaction') next.ensTransaction = decision.ensTransaction
  if (decision.decision === 'name_issued') {
    next.nameIssuedAt = at
    next.ensTransaction = decision.ensTransaction ?? record.ensTransaction
  }
  return next
}
