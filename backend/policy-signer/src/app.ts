import { setTimeout as sleep } from 'node:timers/promises'
import { type GrantClosed, readTopic } from '@probono/shared'
import { type NeedsOperatorReason, planClosing, withOperatorReasons } from './closing.ts'
import { type ClosingJob, closingJob } from './closing-job.ts'
import { type PublishDecision, restoreReservations } from './decision-log.ts'
import { publicKeyType } from './grant-key.ts'
import { cachedListing, LIST_CACHE_MS, listGrants } from './grant-list.ts'
import {
  countCreatedSince,
  countOpenGrants,
  grantView,
  type LedgerSources,
  ledgerFromFeed,
  loadGrantLedger,
} from './ledger.ts'
import { fetchAccount, fetchTopicMessagesSince, type MirrorOptions } from './mirror.ts'
import { labResolverForNames, resolverForNames } from './name-source.ts'
import { type GrantOpenerDeps, grantOpener } from './open-grant.ts'
import type { PrepareTransfer } from './payment-transfer.ts'
import { paymentDesk } from './payments.ts'
import type { ResolveProvider } from './provider-resolver.ts'
import type { GrantRegistry } from './registry.ts'
import { ReservationStore, spendable } from './reservations.ts'
import type { SubmitReturn } from './return-transfer.ts'
import { oneAtATimePerKey, type PerKeyTurn } from './serialized.ts'
import type { ServerDeps } from './server.ts'
import type { Settings } from './settings.ts'
import {
  NONCE_WINDOW_SECONDS,
  NonceMemory,
  type NonceStore,
  type ResolveLab,
  signedGrantOpener,
} from './signed-open.ts'

export type AppSettings = Pick<
  Settings,
  | 'policyKey'
  | 'refundKey'
  | 'maxOpenGrants'
  | 'maxOpenGrantsPerLab'
  | 'maxGrantsPerLabPerDay'
  | 'operatorAccountId'
  | 'facilitatorFeePayer'
  | 'usdcTokenId'
  | 'requestTopicId'
  | 'receiptTopicId'
  | 'names'
  | 'perCallCap'
  | 'mirrorNodeUrl'
  | 'grantsToken'
>

const unixNow = () => Math.floor(Date.now() / 1000)
const DAY_SECONDS = 86_400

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

export function providerResolver(settings: Pick<AppSettings, 'names'>): ResolveProvider {
  return resolverForNames(settings.names)
}

export async function restoredReservations(args: {
  settings: AppSettings
  registry: GrantRegistry
  mirror?: MirrorOptions
  wait?: (ms: number) => Promise<void>
}): Promise<ReservationStore> {
  const { settings, registry } = args
  const options = mirrorOptions(settings, args.mirror)
  const known = new Set((await registry.list()).map((record) => record.grantId))
  const restored = await restoreReservations({
    wait: args.wait ?? ((ms) => sleep(ms)),
    now: unixNow,
    readSince: (fromTimestamp) =>
      fetchTopicMessagesSince(settings.receiptTopicId, fromTimestamp, options),
    operatorAccountId: settings.operatorAccountId,
    isOurGrant: (grantId) => known.has(grantId),
  })
  return new ReservationStore(restored)
}

type SignerCore = {
  settings: AppSettings
  registry: GrantRegistry
  reservations: ReservationStore
  mirror?: MirrorOptions
  resolveLab?: ResolveLab | null
  nonces?: NonceStore
  databaseAnswers?: () => Promise<boolean>
  log?: (line: string) => void
}

type PaymentWiring = {
  createAccount: GrantOpenerDeps['createAccount']
  prepareTransfer: PrepareTransfer
  publish: PublishDecision
}

type ClosingWiring = {
  submitReturn: SubmitReturn
  postClosed: (message: GrantClosed) => Promise<void>
  startupDelaySeconds: number
  wait?: (ms: number) => Promise<void>
}

export type SignerArgs = SignerCore &
  PaymentWiring & {
    inTurn: PerKeyTurn
    closingNeedsOperator: (grantId: string) => readonly NeedsOperatorReason[]
  }

export type ClosingArgs = SignerCore & ClosingWiring & { inTurn: PerKeyTurn }

export type WireArgs = SignerCore & PaymentWiring & ClosingWiring

const defaultLog = (line: string): void => console.error(line)

export function signerDeps(args: SignerArgs): ServerDeps {
  const { settings, registry, reservations, createAccount } = args
  const sources = ledgerSources(settings, args.mirror)
  const policyKey = settings.policyKey.publicKey
  const creationTimes = new Map<string, number>()
  const openGrant = grantOpener({
    registry,
    policyKey,
    refundKey: settings.refundKey.publicKey,
    maxOpenGrants: settings.maxOpenGrants,
    maxOpenGrantsPerLab: settings.maxOpenGrantsPerLab,
    maxGrantsPerLabPerDay: settings.maxGrantsPerLabPerDay,
    countCreatedToday: (records) =>
      countCreatedSince(records, sources.now() - DAY_SECONDS, sources, creationTimes),
    countOpenGrants: (records) => countOpenGrants(records, sources),
    createAccount,
  })
  return {
    policyKey: { type: publicKeyType(policyKey), key: policyKey.toStringRaw() },
    grantsToken: settings.grantsToken,
    openGrant,
    openSignedGrant: signedGrantOpener({
      resolveLab: args.resolveLab ?? labResolverForNames(settings.names),
      accountKey: async (accountId) => (await fetchAccount(accountId, sources.mirror)).key,
      now: sources.now,
      nonces: args.nonces ?? new NonceMemory(NONCE_WINDOW_SECONDS),
      open: openGrant,
    }),
    grantView: async (grantId) => {
      const record = await registry.find(grantId)
      if (!record) return null
      const ledger = await loadGrantLedger(record, sources)
      const now = sources.now()
      const held = reservations.forGrant(grantId)
      const plan = withOperatorReasons(
        planClosing(ledger, held, now),
        args.closingNeedsOperator(grantId),
      )
      return grantView(record, ledger, spendable(ledger, held, now), plan)
    },
    listGrants: cachedListing(
      (query) =>
        listGrants(query, {
          records: () => registry.list(),
          readFeed: sources.readFeed,
          ledgerOf: (record, feed) => ledgerFromFeed(record, feed, sources),
        }),
      LIST_CACHE_MS,
      Date.now,
    ),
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
      log: args.log ?? defaultLog,
      inTurn: args.inTurn,
    }),
    ...(args.databaseAnswers ? { databaseAnswers: args.databaseAnswers } : {}),
  }
}

export function closingJobFor(args: ClosingArgs): ClosingJob {
  const sources = ledgerSources(args.settings, args.mirror)
  return closingJob({
    grants: () => args.registry.list(),
    loadLedger: (record) => loadGrantLedger(record, sources),
    reservations: (grantId) => args.reservations.forGrant(grantId),
    inTurn: args.inTurn,
    submitReturn: args.submitReturn,
    postClosed: args.postClosed,
    now: sources.now,
    wait: args.wait ?? ((ms) => sleep(ms)),
    log: args.log ?? defaultLog,
    startupDelaySeconds: args.startupDelaySeconds,
  })
}

export function wireSigner(args: WireArgs): { server: ServerDeps; closing: ClosingJob } {
  const inTurn = oneAtATimePerKey()
  const closing = closingJobFor({ ...args, inTurn })
  const server = signerDeps({ ...args, inTurn, closingNeedsOperator: closing.needsOperator })
  return { server, closing }
}
