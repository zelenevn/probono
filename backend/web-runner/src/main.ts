import { join } from 'node:path'
import { PublicKey } from '@hiero-ledger/sdk'
import { readTopic } from '@probono/shared'
import { describeNames, nameResolverFrom, signerClient } from '@probono/tools'
import { CallLog } from './call-log.ts'
import { createCallDesk } from './calls.ts'
import { errorMessage } from './errors.ts'
import { GrantIndex } from './grant-index.ts'
import { createGrantDesk } from './grants.ts'
import { mirrorAccountKeyReader } from './mirror-account.ts'
import { createQuoter } from './quotes.ts'
import { createRunnerServer } from './server.ts'
import { createSessions } from './sessions.ts'
import { loadSettings } from './settings.ts'
import { signerGrantReader } from './signer-grants.ts'

async function start(): Promise<void> {
  const settings = loadSettings(process.env)
  const resolve = nameResolverFrom(process.env)
  const sessions = createSessions({
    allowedDomains: settings.allowedDomains,
    readAccountKey: mirrorAccountKeyReader({ mirrorNodeUrl: settings.mirrorNodeUrl }),
  })
  const signer = signerClient({ url: settings.signerUrl, token: settings.signerToken })
  const index = await GrantIndex.open(join(settings.stateDir, 'grants.json'))
  const grants = createGrantDesk({
    index,
    signer,
    signerGrants: signerGrantReader({ url: settings.signerUrl }),
    resolve,
    keysDir: join(settings.stateDir, 'grant-keys'),
    policyKeyHex: settings.policyKeyHex,
    mirror: { mirrorNodeUrl: settings.mirrorNodeUrl },
  })
  const policyKey =
    settings.policyKeyHex.length === 64
      ? PublicKey.fromStringED25519(settings.policyKeyHex)
      : PublicKey.fromStringECDSA(settings.policyKeyHex)
  const calls = createCallDesk({
    grants,
    tools: {
      signer,
      keysDir: join(settings.stateDir, 'grant-keys'),
      resolve,
      policyKey,
      recordsDir: join(settings.stateDir, 'records'),
    },
    readReceipts: (fromSequence) =>
      readTopic({
        topicId: settings.receiptTopicId,
        fromSequence,
        mirrorNodeUrl: settings.mirrorNodeUrl,
      }),
    log: await CallLog.open(join(settings.stateDir, 'calls')),
  })
  const server = createRunnerServer({
    allowedOrigins: settings.allowedOrigins,
    sessions,
    quote: createQuoter({ resolve }),
    grants,
    calls,
  })
  server.listen(settings.port, settings.host, () => {
    console.log(
      `web runner on http://${settings.host}:${settings.port}, ` +
        `sign-in for ${settings.allowedDomains.join(', ')}, ` +
        `names resolved with ${describeNames(settings.names)}, ` +
        `grants opened at ${settings.signerUrl}, state in ${settings.stateDir}`,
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
