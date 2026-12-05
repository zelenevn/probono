import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PublicKey } from '@hiero-ledger/sdk'
import { readTopic } from '@probono/shared'
import { describeNames, nameResolverFrom, signerClient } from '@probono/tools'
import { createCallDesk } from './calls.ts'
import { describeDatabase, openDatabase } from './database.ts'
import { errorMessage } from './errors.ts'
import { createGrantDesk } from './grants.ts'
import { createKeyCipher } from './key-cipher.ts'
import { mirrorAccountKeyReader } from './mirror-account.ts'
import { pgStore } from './pg-store.ts'
import { createQuoter } from './quotes.ts'
import { createRunnerServer } from './server.ts'
import { createSessions } from './sessions.ts'
import { loadSettings } from './settings.ts'
import { signerGrantReader } from './signer-grants.ts'

async function start(): Promise<void> {
  const settings = loadSettings(process.env)
  const cipher = createKeyCipher(settings.keyEncryptionKey)
  const sql = await openDatabase(settings.databaseUrl, (line) => console.log(line))
  const store = pgStore(sql, cipher, { redact: [settings.databaseUrl] })
  await store.checkEncryptionKey().catch(async (error: unknown) => {
    await sql.end({ timeout: 1 })
    throw error
  })
  const recordsDir = await mkdtemp(join(tmpdir(), 'web-runner-records-'))
  const resolve = nameResolverFrom(process.env)
  const sessions = createSessions({
    allowedDomains: settings.allowedDomains,
    readAccountKey: mirrorAccountKeyReader({ mirrorNodeUrl: settings.mirrorNodeUrl }),
    nonces: store.nonces,
  })
  const signer = signerClient({ url: settings.signerUrl, token: settings.signerToken })
  const grants = createGrantDesk({
    index: store.grants,
    signer,
    signerGrants: signerGrantReader({ url: settings.signerUrl }),
    resolve,
    policyKeyHex: settings.policyKeyHex,
    mirror: { mirrorNodeUrl: settings.mirrorNodeUrl },
  })
  const policyKey =
    settings.policyKeyHex.length === 64
      ? PublicKey.fromStringED25519(settings.policyKeyHex)
      : PublicKey.fromStringECDSA(settings.policyKeyHex)
  const calls = createCallDesk({
    grants,
    keys: store.grants,
    tools: { signer, resolve, policyKey, recordsDir },
    readReceipts: (fromSequence) =>
      readTopic({
        topicId: settings.receiptTopicId,
        fromSequence,
        mirrorNodeUrl: settings.mirrorNodeUrl,
      }),
    log: store.calls,
    gate: store.gate,
  })
  const server = createRunnerServer({
    allowedOrigins: settings.allowedOrigins,
    sessions,
    quote: createQuoter({ resolve }),
    grants,
    calls,
    healthy: () => store.healthy(),
  })
  server.listen(settings.port, settings.host, () => {
    console.log(
      `web runner on http://${settings.host}:${settings.port}, ` +
        `sign-in for ${settings.allowedDomains.join(', ')}, ` +
        `names resolved with ${describeNames(settings.names)}, ` +
        `grants opened at ${settings.signerUrl}, ` +
        `state in the database ${describeDatabase(settings.databaseUrl)}`,
    )
  })
  const stop = () => {
    server.close(() => {
      void Promise.allSettled([
        sql.end({ timeout: 5 }),
        rm(recordsDir, { recursive: true, force: true }),
      ])
    })
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
}

start().catch((error: unknown) => {
  console.error(`refusing to start: ${errorMessage(error)}`)
  process.exitCode = 1
})
