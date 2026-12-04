import { restoredReservations, signerDeps } from './app.ts'
import { topicPublisher } from './decision-log.ts'
import { errorMessage } from './errors.ts'
import { hederaAccountCreator, testnetClient } from './hedera.ts'
import { transferPreparer } from './payment-transfer.ts'
import { openRegistryFromLedger } from './rebuild-command.ts'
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
  const server = createSignerServer(
    signerDeps({
      settings,
      registry,
      reservations,
      createAccount: hederaAccountCreator(client),
      prepareTransfer: transferPreparer(client, settings.policyKey),
      publish: topicPublisher(client, settings.receiptTopicId),
    }),
  )
  server.listen(settings.port, settings.host, () => {
    console.log(
      `policy signer on http://${settings.host}:${settings.port}, ` +
        `${registry.list().length} grants rebuilt from the ledger, cached in ${settings.registryPath}, ` +
        `${reservations.all().length} open reservations rebuilt from the receipt log, ` +
        `names resolved with ${resolver}`,
    )
  })

  const stop = () => server.close(() => client.close())
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
}

start().catch((error: unknown) => {
  console.error(`refusing to start: ${errorMessage(error)}`)
  process.exitCode = 1
})
