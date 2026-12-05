import { configRoutes } from './config-route.ts'
import { errorMessage } from './http.ts'
import { policyKeySource } from './policy-key.ts'
import { createPlatformServer } from './server.ts'
import { loadSettings } from './settings.ts'

async function start(): Promise<void> {
  const settings = loadSettings(process.env)
  const policyKey = policyKeySource({ signerUrl: settings.signerUrl })
  const server = createPlatformServer({
    routes: [...configRoutes(settings, policyKey)],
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
