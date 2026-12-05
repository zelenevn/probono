import { postMessage } from '@probono/shared/hedera'
import { restoredReservations, wireSigner } from './app.ts'
import { repeatEvery } from './closing-job.ts'
import { topicPublisher } from './decision-log.ts'
import { errorMessage } from './errors.ts'
import { hederaAccountCreator, testnetClient } from './hedera.ts'
import { transferPreparer } from './payment-transfer.ts'
import { openRegistryFromLedger } from './rebuild-command.ts'
import { returnSubmitter } from './return-transfer.ts'
import { createSignerServer } from './server.ts'
import { loadSettings } from './settings.ts'

async function start(): Promise<void> {
  const settings = await loadSettings(process.env)
  const { registry, skipped } = await openRegistryFromLedger({
    operatorAccountId: settings.operatorAccountId,
    policyPublicKeyHex: settings.policyKey.publicKey.toStringRaw(),
    registryPath: settings.registryPath,
  })
  for (const entry of skipped) {
    console.error(`skipped ${entry.accountId} (${entry.grantId}): ${entry.reason}`)
  }

  console.log('waiting for the receipt log to catch up before rebuilding reservations')
  const reservations = await restoredReservations({ settings, registry })
  const resolver = settings.providerDirectoryPath
    ? `the stand-in provider directory ${settings.providerDirectoryPath}`
    : 'no provider directory, so every payment is refused with resolver_failed'

  const client = testnetClient(settings)
  const wired = wireSigner({
    settings,
    registry,
    reservations,
    createAccount: hederaAccountCreator(client),
    prepareTransfer: transferPreparer(client, settings.policyKey),
    publish: topicPublisher(client, settings.receiptTopicId),
    submitReturn: returnSubmitter({
      client,
      keys: { policyKey: settings.policyKey, refundKey: settings.refundKey },
      operatorAccountId: settings.operatorAccountId,
      tokenId: settings.usdcTokenId,
    }),
    postClosed: async (message) => {
      await postMessage(client, settings.requestTopicId, message)
    },
    startupDelaySeconds: settings.closingStartupDelaySeconds,
  })
  const server = createSignerServer(wired.server)
  const stopClosing = repeatEvery(
    wired.closing.tick,
    settings.closingIntervalSeconds * 1000,
    (line) => console.error(line),
  )
  server.listen(settings.port, settings.host, () => {
    console.log(
      `policy signer on http://${settings.host}:${settings.port}, ` +
        `${registry.list().length} grants rebuilt from the ledger, cached in ${settings.registryPath}, ` +
        `${reservations.all().length} open reservations rebuilt from the receipt log, ` +
        `names resolved with ${resolver}, ` +
        `request feed ${settings.requestTopicId}, receipt log ${settings.receiptTopicId}, ` +
        `closing job every ${settings.closingIntervalSeconds} s from ${settings.closingStartupDelaySeconds} s after startup`,
    )
  })

  const stop = () => {
    stopClosing()
    server.close(() => client.close())
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
}

start().catch((error: unknown) => {
  console.error(`refusing to start: ${errorMessage(error)}`)
  process.exitCode = 1
})
