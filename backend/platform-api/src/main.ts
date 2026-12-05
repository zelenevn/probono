import { readTopic } from '@probono/shared'
import { nameResolverFrom } from '@probono/tools'
import { applicationRoutes } from './applications.ts'
import { configRoutes, watchedHealth } from './config-route.ts'
import { describeDatabase, openDatabase } from './database.ts'
import { topicFeed } from './feed.ts'
import { errorMessage } from './http.ts'
import { mirrorAccounts } from './mirror.ts'
import { PgStore } from './pg-store.ts'
import { policyKeySource } from './policy-key.ts'
import { createPlatformServer } from './server.ts'
import { databaseUrl, loadSettings } from './settings.ts'
import { signerGrants } from './signer-grants.ts'
import { uploadRoutes } from './uploads.ts'
import { toolsVerifier, verificationRoutes } from './verification.ts'

async function start(): Promise<void> {
  const settings = loadSettings(process.env)
  const dbUrl = databaseUrl(process.env)
  const sql = await openDatabase(dbUrl, (line) => console.log(line))
  const store = new PgStore(sql)
  const policyKey = policyKeySource({ signerUrl: settings.signerUrl })
  const resolveName = nameResolverFrom(settings.env)
  const feed = topicFeed((fromSequence) =>
    readTopic({ topicId: settings.requestTopicId, fromSequence }),
  )
  const accounts = mirrorAccounts()
  const allowedDomains = settings.allowedOrigins.map((origin) => new URL(origin).host)
  const server = createPlatformServer({
    routes: [
      ...configRoutes(
        settings,
        policyKey,
        watchedHealth(
          () => store.check(),
          (line) => console.error(line),
        ),
      ),
      ...applicationRoutes({
        accounts,
        resolveName,
        store,
        nonces: store,
        allowedDomains,
        adminToken: settings.adminToken,
      }),
      ...verificationRoutes({ feed, verify: toolsVerifier({ resolve: resolveName, policyKey }) }),
      ...uploadRoutes({
        store,
        nonces: store,
        accounts,
        grants: signerGrants({ signerUrl: settings.signerUrl }),
        feed,
        allowedDomains,
        publicUrl: settings.publicUrl,
      }),
    ],
    allowedOrigins: settings.allowedOrigins,
  })
  server.listen(settings.port, settings.host, () => {
    console.log(
      `platform API on http://${settings.host}:${settings.port}, public at ${settings.publicUrl}, ` +
        `policy signer ${settings.signerUrl}, database ${describeDatabase(dbUrl)}`,
    )
  })
  const stop = () => server.close(() => void sql.end({ timeout: 5 }))
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
}

start().catch((error: unknown) => {
  console.error(`refusing to start: ${errorMessage(error)}`)
  process.exitCode = 1
})
