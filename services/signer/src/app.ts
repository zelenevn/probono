import { readTopic } from '@probono/shared'
import { publicKeyType } from './grant-key.ts'
import { countOpenGrants, grantView, type LedgerSources, loadGrantLedger } from './ledger.ts'
import type { MirrorOptions } from './mirror.ts'
import { type GrantOpenerDeps, grantOpener } from './open-grant.ts'
import type { GrantRegistry } from './registry.ts'
import { reservedAmount } from './reservations.ts'
import type { ServerDeps } from './server.ts'
import type { Settings } from './settings.ts'

export type AppSettings = Pick<
  Settings,
  | 'policyKey'
  | 'refundKey'
  | 'maxOpenGrants'
  | 'operatorAccountId'
  | 'facilitatorFeePayer'
  | 'usdcTokenId'
  | 'requestTopicId'
  | 'mirrorNodeUrl'
  | 'grantsToken'
>

export function ledgerSources(settings: AppSettings, mirror: MirrorOptions = {}): LedgerSources {
  const options = { baseUrl: settings.mirrorNodeUrl, ...mirror }
  return {
    mirror: options,
    readFeed: async () => {
      const feed = await readTopic({
        topicId: settings.requestTopicId,
        mirrorNodeUrl: options.baseUrl,
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
      })
      return feed.messages
    },
    now: () => Math.floor(Date.now() / 1000),
    tokenId: settings.usdcTokenId,
    parties: {
      operatorAccountId: settings.operatorAccountId,
      facilitatorFeePayer: settings.facilitatorFeePayer,
    },
  }
}

export function signerDeps(args: {
  settings: AppSettings
  registry: GrantRegistry
  createAccount: GrantOpenerDeps['createAccount']
  mirror?: MirrorOptions
}): ServerDeps {
  const { settings, registry, createAccount } = args
  const sources = ledgerSources(settings, args.mirror)
  const policyKey = settings.policyKey.publicKey
  return {
    policyKey: { type: publicKeyType(policyKey), key: policyKey.toStringRaw() },
    grantsToken: settings.grantsToken,
    openGrant: grantOpener({
      registry,
      policyKey,
      refundKey: settings.refundKey.publicKey,
      maxOpenGrants: settings.maxOpenGrants,
      countOpenGrants: (records) => countOpenGrants(records, sources),
      createAccount,
    }),
    grantView: async (grantId) => {
      const record = registry.find(grantId)
      if (!record) return null
      const ledger = await loadGrantLedger(record, sources)
      return grantView(record, ledger, reservedAmount(grantId))
    },
  }
}
