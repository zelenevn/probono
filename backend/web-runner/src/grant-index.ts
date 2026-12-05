import type { PrivateKey } from '@hiero-ledger/sdk'
import type { GrantKey } from '@probono/tools'

export type GrantRecord = {
  grantId: string
  accountId: string
  labAccountId: string
  labName: string
  transactionId: string | null
  openedAt: string
}

export type PendingGrant = {
  publicKeyHex: string
  labAccountId: string
  labName: string
  startedAt: string
  grantId: string | null
  accountId: string | null
  transactionId: string | null
}

export type PendingChanges = Partial<Pick<PendingGrant, 'grantId' | 'accountId' | 'transactionId'>>

export type AccountGrants = {
  grants(): Promise<GrantRecord[]>
  pending(): Promise<PendingGrant[]>
  addPending(entry: PendingGrant, key: PrivateKey): Promise<void>
  updatePending(publicKeyHex: string, changes: PendingChanges): Promise<void>
  dropPending(publicKeyHex: string, key: 'keep' | 'drop'): Promise<void>
  promote(publicKeyHex: string, record: GrantRecord): Promise<void>
  knownGrantIds(): Promise<Set<string>>
}

export type GrantIndex = {
  forAccount<R>(labAccountId: string, task: (grants: AccountGrants) => Promise<R>): Promise<R>
  find(grantId: string): Promise<GrantRecord | undefined>
  loadKey(grantId: string): Promise<GrantKey>
}
