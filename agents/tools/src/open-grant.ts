import type { Sleep } from './clock.ts'
import { ToolsError } from './errors.ts'
import { assertGrantAccountKey, parsePolicyKeyHex, readAccountKey } from './grant-account.ts'
import { assignGrantKey, createGrantKey } from './grant-keys.ts'
import type { MirrorOptions } from './mirror.ts'
import { hashscanUrl } from './paid-call.ts'
import type { LabSigner, SignerClient } from './signer-client.ts'

export type OpenGrantDeps = MirrorOptions & {
  signer: Pick<SignerClient, 'openGrant'>
  keysDir: string
  labAccountId: string
  policyKeyHex: string
  lab?: LabSigner
  sleep?: Sleep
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
  const opened = await deps.signer.openGrant(pending.publicKeyHex, deps.labAccountId, deps.lab)
  try {
    const mirrorKey = await readAccountKey(opened.accountId, deps)
    assertGrantAccountKey(mirrorKey, policyKeyHex, pending.publicKeyHex)
  } catch (error) {
    if (!(error instanceof ToolsError)) throw error
    throw new ToolsError(
      error.reason,
      `${error.detail}; grant ${opened.grantId}, account ${opened.accountId} was opened, its key stays in ${pending.path} and is not filed under the grant`,
      { transactionId: opened.transactionId, cause: error },
    )
  }
  const keyPath = await assignGrantKey(deps.keysDir, pending, {
    grantId: opened.grantId,
    accountId: opened.accountId,
    labAccountId: deps.labAccountId,
  })
  return { ...opened, hashscanUrl: hashscanUrl(opened.transactionId), keyPath }
}
