import { signerDeps } from './app.ts'
import { hederaAccountCreator, testnetClient } from './hedera.ts'
import { openRegistryFromLedger } from './rebuild-command.ts'
import { createSignerServer } from './server.ts'
import { loadSettings } from './settings.ts'

const settings = await loadSettings(process.env)

async function registryFromLedger() {
  try {
    return await openRegistryFromLedger({
      operatorAccountId: settings.operatorAccountId,
      policyPublicKeyHex: settings.policyKey.publicKey.toStringRaw(),
      registryPath: settings.registryPath,
    })
  } catch (error) {
    console.error(
      `refusing to start: the registry could not be rebuilt from the ledger: ${String((error as Error)?.message ?? error)}`,
    )
    process.exit(1)
  }
}

const { registry, skipped } = await registryFromLedger()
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

function stop(): void {
  server.close(() => {
    client.close()
    process.exit(0)
  })
}

process.on('SIGINT', stop)
process.on('SIGTERM', stop)
