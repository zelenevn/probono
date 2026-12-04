import { setTimeout as sleep } from 'node:timers/promises'
import { readTopic } from '@probono/shared'
import { type PublishDecision, restoreReservations } from './decision-log.ts'
import { publicKeyType } from './grant-key.ts'
import { countOpenGrants, grantView, type LedgerSources, loadGrantLedger } from './ledger.ts'
import { fetchTopicMessagesSince, type MirrorOptions } from './mirror.ts'
import { type GrantOpenerDeps, grantOpener } from './open-grant.ts'
import type { PrepareTransfer } from './payment-transfer.ts'
import { paymentDesk } from './payments.ts'
import {
  providerDirectoryStandIn,
  type ResolveProvider,
  unconfiguredProviderResolver,
} from './provider-resolver.ts'
import type { GrantRegistry } from './registry.ts'
import { ReservationStore, spendable } from './reservations.ts'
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
  | 'receiptTopicId'
  | 'providerDirectoryPath'
  | 'perCallCap'
  | 'mirrorNodeUrl'
  | 'grantsToken'
>

const unixNow = () => Math.floor(Date.now() / 1000)

function mirrorOptions(settings: AppSettings, mirror: MirrorOptions = {}): MirrorOptions {
  return { baseUrl: settings.mirrorNodeUrl, ...mirror }
}

export function ledgerSources(settings: AppSettings, mirror: MirrorOptions = {}): LedgerSources {
  const options = mirrorOptions(settings, mirror)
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
    now: unixNow,
    tokenId: settings.usdcTokenId,
    parties: {
      operatorAccountId: settings.operatorAccountId,
      facilitatorFeePayer: settings.facilitatorFeePayer,
    },
  }
}

export function providerResolver(
  settings: Pick<AppSettings, 'providerDirectoryPath'>,
): ResolveProvider {
  return settings.providerDirectoryPath
    ? providerDirectoryStandIn(settings.providerDirectoryPath)
    : unconfiguredProviderResolver
}

export async function restoredReservations(args: {
  settings: AppSettings
  registry: GrantRegistry
  mirror?: MirrorOptions
  wait?: (ms: number) => Promise<void>
}): Promise<ReservationStore> {
  const { settings, registry } = args
  const options = mirrorOptions(settings, args.mirror)
  const restored = await restoreReservations({
    wait: args.wait ?? ((ms) => sleep(ms)),
    now: unixNow,
    readSince: (fromTimestamp) =>
      fetchTopicMessagesSince(settings.receiptTopicId, fromTimestamp, options),
    operatorAccountId: settings.operatorAccountId,
    isOurGrant: (grantId) => registry.find(grantId) !== undefined,
  })
  return new ReservationStore(restored)
}

export function signerDeps(args: {
  settings: AppSettings
  registry: GrantRegistry
  reservations: ReservationStore
  createAccount: GrantOpenerDeps['createAccount']
  prepareTransfer: PrepareTransfer
  publish: PublishDecision
  mirror?: MirrorOptions
  log?: (line: string) => void
}): ServerDeps {
  const { settings, registry, reservations, createAccount } = args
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
      const room = spendable(ledger, reservations.forGrant(grantId), sources.now())
      return grantView(record, ledger, room)
    },
    requestPayment: paymentDesk({
      findGrant: (grantId) => registry.find(grantId),
      loadLedger: (record) => loadGrantLedger(record, sources),
      reservations,
      resolve: providerResolver(settings),
      prepareTransfer: args.prepareTransfer,
      publish: args.publish,
      now: sources.now,
      usdcTokenId: settings.usdcTokenId,
      facilitatorFeePayer: settings.facilitatorFeePayer,
      perCallCap: settings.perCallCap,
      log: args.log ?? ((line) => console.error(line)),
    }),
  }
}
