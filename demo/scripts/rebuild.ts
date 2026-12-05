import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { loadJob, loadRecords, readReportInputs, renderReport, sha256Hex } from '@probono/tools'
import { demoRoot, recordsDir, reportsDir, stateDir } from './stack.ts'

const grantId = process.argv[2]
if (!grantId) throw new Error('usage: npm run rebuild -- <grant id>')
const inputs = await readReportInputs(reportsDir, grantId)
const { records } = await loadRecords(recordsDir, inputs.transactionIds)
const html = renderReport({
  job: await loadJob(demoRoot),
  grant: inputs.grant,
  records,
  attempts: inputs.attempts,
  settled: inputs.settled,
  uncheckedReceipts: inputs.uncheckedReceipts,
})
const directory = join(stateDir, 'rebuilt')
await mkdir(directory, { recursive: true })
const path = join(directory, `${grantId}.html`)
await writeFile(path, html)
const original = await readFile(join(reportsDir, `${grantId}.html`))
const rebuilt = Buffer.from(html, 'utf8')
process.stdout.write(
  `${JSON.stringify(
    {
      original: { path: join(reportsDir, `${grantId}.html`), sha256: sha256Hex(original) },
      rebuilt: { path, sha256: sha256Hex(rebuilt) },
      identical: original.equals(rebuilt),
    },
    null,
    2,
  )}\n`,
)
process.exitCode = original.equals(rebuilt) ? 0 : 1
