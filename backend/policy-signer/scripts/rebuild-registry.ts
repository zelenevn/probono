import { connectDatabase, describeDatabaseUrl } from '../src/database.ts'
import { migrate } from '../src/migrations.ts'
import { runRebuild } from '../src/rebuild-command.ts'
import { PostgresGrantRegistry } from '../src/registry-postgres.ts'
import { loadSettings } from '../src/settings.ts'

const write = process.argv.includes('--write')
const settings = await loadSettings(process.env)
const database = await connectDatabase(settings.databaseUrl)
const stored = `the registry in ${describeDatabaseUrl(settings.databaseUrl)}`
try {
  await migrate(database)
  const report = await runRebuild({
    operatorAccountId: settings.operatorAccountId,
    policyPublicKeyHex: settings.policyKey.publicKey.toStringRaw(),
    registry: new PostgresGrantRegistry(database),
    write,
  })

  console.log(
    `ledger: ${report.rebuilt.length} grant accounts created by ${settings.operatorAccountId} ` +
      `under this policy key; ${stored}: ${report.stored.length} grants`,
  )
  for (const skipped of report.skipped) {
    console.log(`skipped ${skipped.accountId} (${skipped.grantId}): ${skipped.reason}`)
  }
  for (const other of report.otherPolicy) {
    console.log(`under another policy key, not ours: ${other.accountId} (${other.grantId})`)
  }
  if (report.equal) {
    console.log(`the registry rebuilt from the ledger equals ${stored}`)
  } else {
    console.log(`the registry rebuilt from the ledger differs from ${stored}`)
    console.log(JSON.stringify({ ledger: report.rebuilt, stored: report.stored }, null, 2))
  }
  if (report.written) {
    console.log(`merged the ledger into ${stored}; no entry was dropped`)
  }
  if (report.skipped.length > 0) {
    console.log(`${report.skipped.length} grant accounts were skipped`)
    process.exitCode = 1
  }
  if (!report.equal && !report.written) process.exitCode = 1
} finally {
  await database.close()
}
