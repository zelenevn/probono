import { assertGrantAccountKey, parsePolicyKeyHex, readAccountKey } from './grant-account.ts'
import { assignGrantKey, createGrantKey } from './grant-keys.ts'
import type { MirrorOptions } from './mirror.ts'
import { hashscanUrl } from './paid-call.ts'
import type { SignerClient } from './signer-client.ts'

export type OpenGrantDeps = MirrorOptions & {
  signer: Pick<SignerClient, 'openGrant'>
  keysDir: string
  labAccountId: string
  policyKeyHex: string
  sleep?: (ms: number) => Promise<void>
}

export type OpenedGrant = {
  grantId: string
  accountId: string
  transactionId: string
  hashscanUrl: string
  keyPath: string
}

export async function openGrant(deps: OpenGrantDeps): Promise<OpenedGrant> {
  const policyKeyHex = parsePolicyKeyHex(deps.policyKeyHex)
  const pending = await createGrantKey(deps.keysDir)
  const opened = await deps.signer.openGrant(pending.publicKeyHex, deps.labAccountId)
  const mirrorKey = await readAccountKey(opened.accountId, deps)
  assertGrantAccountKey(mirrorKey, policyKeyHex, pending.publicKeyHex)
  const keyPath = await assignGrantKey(deps.keysDir, pending, {
    grantId: opened.grantId,
    accountId: opened.accountId,
    labAccountId: deps.labAccountId,
  })
  return { ...opened, hashscanUrl: hashscanUrl(opened.transactionId), keyPath }
}
