import { signerDeps } from './app.ts'
import { errorMessage } from './errors.ts'
import { hederaAccountCreator, testnetClient } from './hedera.ts'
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

  const client = testnetClient(settings)
  const server = createSignerServer(
    signerDeps({ settings, registry, createAccount: hederaAccountCreator(client) }),
  )
  server.listen(settings.port, settings.host, () => {
    console.log(
      `policy signer on http://${settings.host}:${settings.port}, ` +
        `${registry.list().length} grants rebuilt from the ledger, cached in ${settings.registryPath}`,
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
