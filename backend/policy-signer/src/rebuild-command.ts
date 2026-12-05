import type { MirrorOptions } from './mirror.ts'
import { type GrantRecord, type GrantRegistry, sameRegistry } from './registry.ts'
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
  stored: GrantRecord[]
  equal: boolean
  written: boolean
}

type LedgerSource = {
  operatorAccountId: string
  policyPublicKeyHex: string
  registry: GrantRegistry
  mirror?: MirrorOptions
}

async function rebuildFromLedger(source: LedgerSource): Promise<RebuiltRegistry> {
  const created = await fetchCreatedGrantAccounts(source.operatorAccountId, source.mirror)
  return rebuildRegistry(created, source.operatorAccountId, source.policyPublicKeyHex)
}

export async function runRebuild(args: LedgerSource & { write: boolean }): Promise<RebuildReport> {
  const { grants, skipped, otherPolicy } = await rebuildFromLedger(args)
  const stored = await args.registry.list()
  const equal = sameRegistry(grants, stored)
  if (args.write) await args.registry.mergeLedger(grants)
  return { rebuilt: grants, skipped, otherPolicy, stored, equal, written: args.write }
}

export async function openRegistryFromLedger(
  source: LedgerSource,
): Promise<{ registry: GrantRegistry; skipped: SkippedAccount[]; otherPolicy: SkippedAccount[] }> {
  const { skipped, otherPolicy } = await source.registry.replaceFromLedger(() =>
    rebuildFromLedger(source),
  )
  return { registry: source.registry, skipped, otherPolicy }
}
