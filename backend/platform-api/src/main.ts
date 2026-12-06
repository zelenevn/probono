import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { readTopic } from '@probono/shared'
import { nameResolverFrom } from '@probono/tools'
import { ApplicationStore } from './application-store.ts'
import { applicationRoutes } from './applications.ts'
import { autoApprover } from './auto-approve.ts'
import { configRoutes } from './config-route.ts'
import { mirrorCreations } from './creations.ts'
import { topicFeed } from './feed.ts'
import { errorMessage } from './http.ts'
import { mirrorAccounts } from './mirror.ts'
import { NonceBook } from './nonces.ts'
import { PairingStore } from './pairing-store.ts'
import { pairingRoutes } from './pairings.ts'
import { policyKeySource } from './policy-key.ts'
import { registrar } from './registrar.ts'
import { createPlatformServer } from './server.ts'
import { loadSettings } from './settings.ts'
import { signerGrants } from './signer-grants.ts'
import { UploadStore, uploadRoutes } from './uploads.ts'
import { toolsVerifier, verificationRoutes } from './verification.ts'

async function start(): Promise<void> {
  const settings = loadSettings(process.env)
  const policyKey = policyKeySource({ signerUrl: settings.signerUrl })
  const resolveName = nameResolverFrom(settings.env)
  const feed = topicFeed((fromSequence) =>
    readTopic({ topicId: settings.requestTopicId, fromSequence }),
  )
  const nonces = new NonceBook(join(settings.stateDir, 'nonces.json'))
  const accounts = mirrorAccounts()
  const applications = new ApplicationStore(join(settings.stateDir, 'applications.json'))
  const allowedDomains = settings.allowedOrigins.map((origin) => new URL(origin).host)
  const auto = settings.autoApprove
    ? autoApprover({
        store: applications,
        resolveName,
        admit: registrar(),
        sleep: (ms) => sleep(ms),
        log: (line) => console.log(line),
      })
    : null
  const server = createPlatformServer({
    routes: [
      ...configRoutes(settings, policyKey),
      ...applicationRoutes({
        accounts,
        resolveName,
        store: applications,
        nonces,
        allowedDomains,
        adminToken: settings.adminToken,
        onSubmitted: auto ? (record) => void auto.approve(record.id) : undefined,
      }),
      ...pairingRoutes({
        store: new PairingStore(join(settings.stateDir, 'pairings.json')),
        applications,
        accounts,
        creations: mirrorCreations(),
        frontendUrl: settings.frontendUrl,
      }),
      ...verificationRoutes({ feed, verify: toolsVerifier({ resolve: resolveName, policyKey }) }),
      ...uploadRoutes({
        store: new UploadStore(settings.stateDir),
        nonces,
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
        `policy signer ${settings.signerUrl}, state in ${settings.stateDir}`,
    )
    if (auto) {
      console.log('demo auto-approve is on: every application is approved and its name issued')
      void auto.sweep()
    }
  })
  const stop = () => server.close()
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
}

start().catch((error: unknown) => {
  console.error(`refusing to start: ${errorMessage(error)}`)
  process.exitCode = 1
})
