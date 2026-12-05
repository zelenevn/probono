import type { MirrorOptions } from './mirror.ts'
import {
  type GrantRecord,
  GrantRegistry,
  loadRegistry,
  mergeRegistries,
  sameRegistry,
  saveRegistry,
} from './registry.ts'
import {
  fetchCreatedGrantAccounts,
  type RebuiltRegistry,
  rebuildRegistry,
  type SkippedAccount,
} from './registry-rebuild.ts'

type RebuildReport = {
  rebuilt: GrantRecord[]
  skipped: SkippedAccount[]
  otherPolicy: SkippedAccount[]
  file: GrantRecord[]
  equal: boolean
  written: boolean
}

type LedgerSource = {
  operatorAccountId: string
  policyPublicKeyHex: string
  registryPath: string
  mirror?: MirrorOptions
}

async function rebuildFromLedger(source: LedgerSource): Promise<RebuiltRegistry> {
  const created = await fetchCreatedGrantAccounts(source.operatorAccountId, source.mirror)
  return rebuildRegistry(created, source.operatorAccountId, source.policyPublicKeyHex)
}

export async function runRebuild(args: LedgerSource & { write: boolean }): Promise<RebuildReport> {
  const { grants, skipped, otherPolicy } = await rebuildFromLedger(args)
  const file = loadRegistry(args.registryPath)
  const equal = sameRegistry(grants, file)
  if (args.write) await saveRegistry(args.registryPath, mergeRegistries(file, grants))
  return { rebuilt: grants, skipped, otherPolicy, file, equal, written: args.write }
}

export async function openRegistryFromLedger(
  source: LedgerSource,
): Promise<{ registry: GrantRegistry; skipped: SkippedAccount[]; otherPolicy: SkippedAccount[] }> {
  const { grants, skipped, otherPolicy } = await rebuildFromLedger(source)
  return {
    registry: await GrantRegistry.fromRecordsAndSave(source.registryPath, grants),
    skipped,
    otherPolicy,
  }
}
