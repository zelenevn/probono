import type { MirrorOptions } from './mirror.ts'
import { type GrantRecord, loadRegistry, sameRegistry, saveRegistry } from './registry.ts'
import {
  fetchCreatedGrantAccounts,
  rebuildRegistry,
  type SkippedAccount,
} from './registry-rebuild.ts'

export type RebuildReport = {
  rebuilt: GrantRecord[]
  skipped: SkippedAccount[]
  file: GrantRecord[]
  equal: boolean
  written: boolean
}

export async function runRebuild(args: {
  operatorAccountId: string
  policyPublicKeyHex: string
  registryPath: string
  mirror?: MirrorOptions
  write: boolean
}): Promise<RebuildReport> {
  const created = await fetchCreatedGrantAccounts(args.operatorAccountId, args.mirror)
  const { grants, skipped } = rebuildRegistry(
    created,
    args.operatorAccountId,
    args.policyPublicKeyHex,
  )
  const file = loadRegistry(args.registryPath)
  const equal = sameRegistry(grants, file)
  if (args.write) saveRegistry(args.registryPath, grants)
  return { rebuilt: grants, skipped, file, equal, written: args.write }
}
