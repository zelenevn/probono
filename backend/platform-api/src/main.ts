import { join } from 'node:path'
import { nameResolverFrom } from '@probono/tools'
import { ApplicationStore } from './application-store.ts'
import { applicationRoutes } from './applications.ts'
import { configRoutes } from './config-route.ts'
import { errorMessage } from './http.ts'
import { mirrorAccounts } from './mirror.ts'
import { NonceBook } from './nonces.ts'
import { policyKeySource } from './policy-key.ts'
import { createPlatformServer } from './server.ts'
import { loadSettings } from './settings.ts'

async function start(): Promise<void> {
  const settings = loadSettings(process.env)
  const policyKey = policyKeySource({ signerUrl: settings.signerUrl })
  const nonces = new NonceBook(join(settings.stateDir, 'nonces.json'))
  const server = createPlatformServer({
    routes: [
      ...configRoutes(settings, policyKey),
      ...applicationRoutes({
        accounts: mirrorAccounts(),
        resolveName: nameResolverFrom(settings.env),
        store: new ApplicationStore(join(settings.stateDir, 'applications.json')),
        nonces,
        allowedDomains: settings.allowedOrigins.map((origin) => new URL(origin).host),
        adminToken: settings.adminToken,
      }),
    ],
    allowedOrigins: settings.allowedOrigins,
  })
  server.listen(settings.port, settings.host, () => {
    console.log(
      `platform API on http://${settings.host}:${settings.port}, public at ${settings.publicUrl}, ` +
        `policy signer ${settings.signerUrl}, state in ${settings.stateDir}`,
    )
  })
  const stop = () => server.close()
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
}

start().catch((error: unknown) => {
  console.error(`refusing to start: ${errorMessage(error)}`)
  process.exitCode = 1
})
