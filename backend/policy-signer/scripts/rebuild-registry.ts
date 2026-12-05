import { runRebuild } from '../src/rebuild-command.ts'
import { loadSettings } from '../src/settings.ts'

const write = process.argv.includes('--write')
const settings = await loadSettings(process.env)
const report = await runRebuild({
  operatorAccountId: settings.operatorAccountId,
  policyPublicKeyHex: settings.policyKey.publicKey.toStringRaw(),
  registryPath: settings.registryPath,
  write,
})

console.log(
  `ledger: ${report.rebuilt.length} grant accounts created by ${settings.operatorAccountId} ` +
    `under this policy key; ${settings.registryPath}: ${report.file.length} grants`,
)
for (const skipped of report.skipped) {
  console.log(`skipped ${skipped.accountId} (${skipped.grantId}): ${skipped.reason}`)
}
for (const other of report.otherPolicy) {
  console.log(`under another policy key, not ours: ${other.accountId} (${other.grantId})`)
}
if (report.equal) {
  console.log('the registry rebuilt from the ledger equals the registry file')
} else {
  console.log('the registry rebuilt from the ledger differs from the registry file')
  console.log(JSON.stringify({ ledger: report.rebuilt, file: report.file }, null, 2))
}
if (report.written) {
  console.log(`merged the ledger into ${settings.registryPath}; no entry was dropped`)
}
if (report.skipped.length > 0) {
  console.log(`${report.skipped.length} grant accounts were skipped`)
  process.exitCode = 1
}
if (!report.equal && !report.written) process.exitCode = 1
