import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ToolsError } from './errors.ts'
import { type GrantLedger, grantLedgerFrom } from './grant-ledger.ts'
import { isRecord, transactionIdPattern } from './patterns.ts'
import { type CallRecord, loadCallRecord } from './records.ts'
import type { Attempt } from './report.ts'

export type WrittenReport = { path: string; sha256: string; bytes: number }

const grantIdForm = /^[a-z0-9-]{4,40}$/

export function reportPath(directory: string, grantId: string): string {
  if (!grantIdForm.test(grantId)) throw new RangeError(`not a grant ID: ${grantId}`)
  return join(directory, `${grantId}.html`)
}

export function sha256Hex(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export async function loadRecords(
  directory: string,
  transactionIds: readonly string[],
): Promise<{ records: CallRecord[]; missing: string[] }> {
  const unique = [...new Set(transactionIds)]
  const loaded = await Promise.all(unique.map((id) => loadCallRecord(directory, id)))
  return {
    records: loaded.filter((record): record is CallRecord => record !== null),
    missing: unique.filter((_, index) => loaded[index] === null),
  }
}

export async function writeReport(
  directory: string,
  grantId: string,
  html: string,
): Promise<WrittenReport> {
  const path = reportPath(directory, grantId)
  const bytes = Buffer.from(html, 'utf8')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const partial = `${path}.partial`
  await writeFile(partial, bytes, { mode: 0o644 })
  await rename(partial, path)
  return { path, sha256: sha256Hex(bytes), bytes: bytes.length }
}

export async function readReport(
  directory: string,
  grantId: string,
): Promise<WrittenReport & { content: Buffer }> {
  const path = reportPath(directory, grantId)
  const content = await readFile(path)
  return { path, sha256: sha256Hex(content), bytes: content.length, content }
}

export type ReportInputs = {
  grant: GrantLedger
  attempts: Attempt[]
  transactionIds: string[]
  settled: boolean
  uncheckedReceipts: string[]
}

function inputsPath(directory: string, grantId: string): string {
  return reportPath(directory, grantId).replace(/\.html$/, '.inputs.json')
}

export async function writeReportInputs(directory: string, inputs: ReportInputs): Promise<string> {
  const path = inputsPath(directory, inputs.grant.grantId)
  const grant = inputs.grant
  const snapshot = {
    grant: {
      grantId: grant.grantId,
      account: grant.account,
      state: grant.state,
      terms: {
        title: grant.title,
        budget: grant.budget.toString(),
        plan: grant.plan.map((line) => ({ ...line, unitPrice: line.unitPrice.toString() })),
      },
      accepted: grant.accepted.toString(),
      spent: grant.spent.toString(),
      refunded: grant.refunded.toString(),
      reserved: grant.reserved.toString(),
      payments: grant.payments.map((entry) => ({ ...entry, amount: entry.amount.toString() })),
    },
    attempts: inputs.attempts,
    transactionIds: inputs.transactionIds,
    settled: inputs.settled,
    uncheckedReceipts: inputs.uncheckedReceipts,
  }
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await writeFile(path, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o644 })
  return path
}

function snapshotError(path: string, detail: string): ToolsError {
  return new ToolsError('config_invalid', `the report inputs ${path}: ${detail}`)
}

function transactionIdsFrom(value: unknown, field: string, path: string): string[] {
  if (!Array.isArray(value)) throw snapshotError(path, `${field} is missing or not a list`)
  return value.map((id, index) => {
    if (typeof id !== 'string' || !transactionIdPattern.test(id))
      throw snapshotError(path, `${field}[${index}] is not a transaction ID`)
    return id
  })
}

function attemptsFrom(value: unknown, path: string): Attempt[] {
  if (!Array.isArray(value)) throw snapshotError(path, 'attempts is missing or not a list')
  return value.map((entry, index) => {
    const valid =
      isRecord(entry) &&
      typeof entry.promptSha256 === 'string' &&
      /^[0-9a-f]{64}$/.test(entry.promptSha256) &&
      (entry.ok === null || typeof entry.ok === 'boolean') &&
      (entry.reason === null || typeof entry.reason === 'string')
    if (!valid) throw snapshotError(path, `attempts[${index}] is not an attempt`)
    return { promptSha256: entry.promptSha256, ok: entry.ok, reason: entry.reason } as Attempt
  })
}

export async function readReportInputs(directory: string, grantId: string): Promise<ReportInputs> {
  const path = inputsPath(directory, grantId)
  let snapshot: unknown
  try {
    snapshot = JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    throw snapshotError(path, error instanceof SyntaxError ? 'not JSON' : String(error))
  }
  if (!isRecord(snapshot)) throw snapshotError(path, 'not an object')
  const grant = grantLedgerFrom(snapshot.grant, grantId)
  if (snapshot.settled !== undefined && typeof snapshot.settled !== 'boolean')
    throw snapshotError(path, 'settled is not true or false')
  return {
    grant,
    attempts: attemptsFrom(snapshot.attempts, path),
    transactionIds: transactionIdsFrom(snapshot.transactionIds, 'transactionIds', path),
    settled: typeof snapshot.settled === 'boolean' ? snapshot.settled : grant.reserved === 0n,
    uncheckedReceipts:
      snapshot.uncheckedReceipts === undefined
        ? []
        : transactionIdsFrom(snapshot.uncheckedReceipts, 'uncheckedReceipts', path),
  }
}
