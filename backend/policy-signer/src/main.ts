import { postMessage } from '@probono/shared/hedera'
import { restoredReservations, wireSigner } from './app.ts'
import { repeatEvery } from './closing-job.ts'
import { connectDatabase, describeDatabaseUrl } from './database.ts'
import { topicPublisher } from './decision-log.ts'
import { errorMessage } from './errors.ts'
import { hederaAccountCreator, testnetClient } from './hedera.ts'
import { migrate } from './migrations.ts'
import { describeNames } from './name-source.ts'
import { PostgresNonceStore } from './nonces-postgres.ts'
import { transferPreparer } from './payment-transfer.ts'
import { openRegistryFromLedger } from './rebuild-command.ts'
import { type ImportOutcome, PostgresGrantRegistry } from './registry-postgres.ts'
import { returnSubmitter } from './return-transfer.ts'
import { createSignerServer } from './server.ts'
import { loadSettings } from './settings.ts'
import { NONCE_WINDOW_SECONDS } from './signed-open.ts'

function describeImport(outcome: ImportOutcome, path: string): string {
  switch (outcome.status) {
    case 'no_file':
      return `no registry file at ${path}, nothing to import`
    case 'already_imported':
      return `the registry file was imported on ${outcome.importedAt.toISOString()}, not importing again`
    case 'not_empty':
      return `the database registry already holds grants, not importing ${path}`
    case 'imported':
      return `imported ${outcome.grants} grants from ${path} into the database`
  }
}

async function start(): Promise<void> {
  const settings = await loadSettings(process.env)
  const database = await connectDatabase(settings.databaseUrl)
  const applied = await migrate(database)
  console.log(
    `database ${describeDatabaseUrl(settings.databaseUrl)}: ` +
      (applied.length > 0 ? `applied migrations ${applied.join(', ')}` : 'schema up to date'),
  )
  const stored = new PostgresGrantRegistry(database)
  console.log(describeImport(await stored.importFile(settings.registryPath), settings.registryPath))
  const { registry, skipped } = await openRegistryFromLedger({
    operatorAccountId: settings.operatorAccountId,
    policyPublicKeyHex: settings.policyKey.publicKey.toStringRaw(),
    registry: stored,
  })
  for (const entry of skipped) {
    console.error(`skipped ${entry.accountId} (${entry.grantId}): ${entry.reason}`)
  }

  console.log('waiting for the receipt log to catch up before rebuilding reservations')
  const reservations = await restoredReservations({ settings, registry })
  const resolver = describeNames(settings.names)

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
    nonces: new PostgresNonceStore(database, NONCE_WINDOW_SECONDS),
    databaseAnswers: database.ping,
  })
  const server = createSignerServer(wired.server)
  const stopClosing = repeatEvery(
    wired.closing.tick,
    settings.closingIntervalSeconds * 1000,
    (line) => console.error(line),
  )
  const grants = (await registry.list()).length
  server.listen(settings.port, settings.host, () => {
    console.log(
      `policy signer on http://${settings.host}:${settings.port}, ` +
        `${grants} grants rebuilt from the ledger, kept in the database ${describeDatabaseUrl(settings.databaseUrl)}, ` +
        `${reservations.all().length} open reservations rebuilt from the receipt log, ` +
        `names resolved with ${resolver}, ` +
        `request feed ${settings.requestTopicId}, receipt log ${settings.receiptTopicId}, ` +
        `closing job every ${settings.closingIntervalSeconds} s from ${settings.closingStartupDelaySeconds} s after startup`,
    )
  })

  const stop = () => {
    stopClosing()
    server.close(() => {
      client.close()
      database.close().catch((error: unknown) => {
        console.error(`closing the database failed: ${errorMessage(error)}`)
      })
    })
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
}

start().catch((error: unknown) => {
  console.error(`refusing to start: ${errorMessage(error)}`)
  process.exitCode = 1
})
