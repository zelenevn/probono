import { entityIdPattern } from '@probono/shared'
import { grantIdPattern } from './grant-id.ts'
import { checkGrantKey } from './grant-key-check.ts'
import {
  fetchAccount,
  fetchAccountCreations,
  type LedgerTransaction,
  type MirrorAccount,
  type MirrorOptions,
} from './mirror.ts'
import { type GrantRecord, RegistryError } from './registry.ts'

export type CreatedAccount = { creation: LedgerTransaction; account: MirrorAccount }

export type SkippedAccount = { accountId: string; grantId: string; reason: string }

export type RebuiltRegistry = {
  grants: GrantRecord[]
  skipped: SkippedAccount[]
  otherPolicy: SkippedAccount[]
}

const GRANT_MEMO_PREFIX = 'probono:grant:'
const creationMemoPattern = /^probono:grant:([^ ]+) lab:([^ ]+)$/

export function grantAccountMemo(grantId: string): string {
  return `${GRANT_MEMO_PREFIX}${grantId}`
}

export function creationMemo(grantId: string, labAccountId: string): string {
  return `${grantAccountMemo(grantId)} lab:${labAccountId}`
}

export function parseCreationMemo(memo: string): { grantId: string; labAccountId: string } | null {
  const match = creationMemoPattern.exec(memo)
  if (!match) return null
  const [, grantId = '', labAccountId = ''] = match
  if (!grantIdPattern.test(grantId) || !entityIdPattern.test(labAccountId)) return null
  return { grantId, labAccountId }
}

function payerOf(transactionId: string): string {
  return transactionId.split('-')[0] ?? ''
}

function skipReason(
  { creation, account }: CreatedAccount,
  grantId: string,
  operatorAccountId: string,
): string | null {
  if (creation.result !== 'SUCCESS') return 'creation_failed'
  if (payerOf(creation.transactionId) !== operatorAccountId) return 'not_created_by_operator'
  if (!creation.entityId || creation.entityId !== account.accountId) return 'no_account'
  if (account.memo !== grantAccountMemo(grantId)) return 'account_memo_mismatch'
  if (account.deleted) return 'account_deleted'
  return null
}

export function rebuildRegistry(
  created: CreatedAccount[],
  operatorAccountId: string,
  policyPublicKeyHex: string,
): RebuiltRegistry {
  const rebuilt: RebuiltRegistry = { grants: [], skipped: [], otherPolicy: [] }
  for (const entry of created) {
    const memo = parseCreationMemo(entry.creation.memo)
    if (!memo) continue
    const accountId = entry.creation.entityId ?? entry.account.accountId
    const reason = skipReason(entry, memo.grantId, operatorAccountId)
    if (reason) {
      rebuilt.skipped.push({ accountId, grantId: memo.grantId, reason })
      continue
    }
    const keyCheck = checkGrantKey(entry.account.key, policyPublicKeyHex)
    if (!keyCheck.ok) {
      const refusal = { accountId, grantId: memo.grantId, reason: keyCheck.reason }
      if (keyCheck.reason === 'policy_key_mismatch') rebuilt.otherPolicy.push(refusal)
      else rebuilt.skipped.push(refusal)
      continue
    }
    if (rebuilt.grants.some((grant) => grant.grantId === memo.grantId)) {
      throw new RegistryError(`two grant accounts on the ledger claim grant ${memo.grantId}`)
    }
    rebuilt.grants.push({
      grantId: memo.grantId,
      accountId,
      labGrantKey: keyCheck.keys.lab.hex,
      labAccountId: memo.labAccountId,
    })
  }
  return rebuilt
}

export async function fetchCreatedGrantAccounts(
  operatorAccountId: string,
  options: MirrorOptions = {},
): Promise<CreatedAccount[]> {
  const operator = await fetchAccount(operatorAccountId, options)
  const creations = await fetchAccountCreations(
    operatorAccountId,
    operator.createdTimestamp,
    options,
  )
  const created: CreatedAccount[] = []
  for (const creation of creations) {
    if (!parseCreationMemo(creation.memo) || !creation.entityId) continue
    created.push({ creation, account: await fetchAccount(creation.entityId, options) })
  }
  return created
}
