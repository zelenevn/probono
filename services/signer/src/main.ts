import { signerDeps } from './app.ts'
import { hederaAccountCreator, testnetClient } from './hedera.ts'
import { GrantRegistry } from './registry.ts'
import { createSignerServer } from './server.ts'
import { loadSettings } from './settings.ts'

const settings = await loadSettings(process.env)
const client = testnetClient(settings)
const registry = GrantRegistry.open(settings.registryPath)
const server = createSignerServer(
  signerDeps({ settings, registry, createAccount: hederaAccountCreator(client) }),
)

server.listen(settings.port, settings.host, () => {
  console.log(
    `policy signer on http://${settings.host}:${settings.port}, ` +
      `${registry.list().length} grants in ${settings.registryPath}`,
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
