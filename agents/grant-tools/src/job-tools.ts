import { readFile } from 'node:fs/promises'
import {
  type Attempt,
  type CallRecord,
  formatUsdc,
  type GrantLedger,
  jobItems,
  jobRows,
  type LiteratureJob,
  loadJob,
  loadRecords,
  plannedCalls,
  renderReport,
  reportStatus,
  SYNTHESIS_MAX_CHARS,
  ToolsError,
  writeReport,
  writeReportInputs,
} from '@probono/tools'
import { z } from 'zod'
import type { Backend } from './backend.ts'
import type { ServerConfig } from './config.ts'
import { grantId, noInput, REFUSALS_ARE_RESULTS } from './fields.ts'
import { defineTool, PAID_CALL_SEED, type ToolSpec } from './tools.ts'

export const reportWaits = { signerRounds: 20, receiptRounds: 6, pauseMs: 5_000 }

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms))

async function theJob(config: ServerConfig): Promise<LiteratureJob> {
  if (!config.jobDir) throw new ToolsError('config_invalid', 'PROBONO_JOB_DIR is not set')
  const job = await loadJob(config.jobDir)
  if (job.settings.seed !== PAID_CALL_SEED) {
    throw new ToolsError(
      'config_invalid',
      `the job asks for seed ${job.settings.seed}, but paid_call sends seed ${PAID_CALL_SEED}`,
    )
  }
  return job
}

type LoggedCall = { promptSha256: string; ok: boolean | null; reason: string | null; ids: string[] }

function loggedPaidCall(line: string, grant: string): LoggedCall[] {
  let entry: unknown
  try {
    entry = JSON.parse(line)
  } catch {
    return []
  }
  if (typeof entry !== 'object' || entry === null) return []
  const { tool, stage, inputs, ok, reason, transactions } = entry as Record<string, unknown>
  if (tool !== 'paid_call' || stage !== 'after' || typeof inputs !== 'object' || !inputs) return []
  const { grant_id: loggedGrant, prompt } = inputs as Record<string, unknown>
  const sha256 = (prompt as { sha256?: unknown } | undefined)?.sha256
  if (loggedGrant !== grant || typeof sha256 !== 'string') return []
  return [
    {
      promptSha256: sha256,
      ok: typeof ok === 'boolean' ? ok : null,
      reason: typeof reason === 'string' ? reason : null,
      ids: Array.isArray(transactions) ? transactions.filter((id) => typeof id === 'string') : [],
    },
  ]
}

async function loggedCalls(config: ServerConfig, grant: string): Promise<LoggedCall[]> {
  let text: string
  try {
    text = await readFile(config.decisionLog, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  return text.split('\n').flatMap((line) => loggedPaidCall(line, grant))
}

function attemptsOf(calls: readonly LoggedCall[]): Attempt[] {
  return calls.map(({ promptSha256, ok, reason }) => ({ promptSha256, ok, reason }))
}

function paidIds(calls: readonly LoggedCall[], ledger: GrantLedger): string[] {
  return [
    ...ledger.payments.map((entry) => entry.transactionId),
    ...calls.flatMap((call) => call.ids),
  ]
}

async function settledLedger(backend: Backend, grant: string, expected: readonly string[]) {
  const isSettled = (ledger: GrantLedger) => {
    const counted = new Set(ledger.payments.map((entry) => entry.transactionId))
    return ledger.reserved === 0n && expected.every((id) => counted.has(id))
  }
  let ledger = await backend.grantLedger(grant)
  for (let round = 1; round < reportWaits.signerRounds && !isSettled(ledger); round += 1) {
    await pause(reportWaits.pauseMs)
    ledger = await backend.grantLedger(grant)
  }
  return { ledger, settled: isSettled(ledger) }
}

type ReceiptError = { transactionId: string; error: string }

async function checkReceipts(
  backend: Backend,
  config: ServerConfig,
  ids: readonly string[],
): Promise<ReceiptError[]> {
  let open = [...ids]
  let errors: ReceiptError[] = []
  for (let round = 0; round < reportWaits.receiptRounds && open.length > 0; round += 1) {
    if (round > 0) await pause(reportWaits.pauseMs)
    const { records } = await loadRecords(config.recordsDir, open)
    const unchecked = records.filter((record) => record.receipt?.status !== 'matched')
    const results = await Promise.all(
      unchecked.map((record) =>
        backend.checkReceipt(record.transactionId, 0).then(
          (check) => ({ id: record.transactionId, status: check.status, error: null }),
          (error: unknown) => ({
            id: record.transactionId,
            status: 'error',
            error: error instanceof Error ? error.message : String(error),
          }),
        ),
      ),
    )
    errors = results.flatMap((result) =>
      result.error === null ? [] : [{ transactionId: result.id, error: result.error }],
    )
    open = results
      .filter((result) => result.status === 'missing' || result.status === 'error')
      .map((result) => result.id)
  }
  return errors
}

function unitPrice(ledger: GrantLedger, job: LiteratureJob): bigint | null {
  const line = ledger.plan.find(
    (entry) => entry.provider === job.settings.provider && entry.model === job.settings.model,
  )
  return line?.unitPrice ?? null
}

function receiptCounts(records: readonly CallRecord[], unchecked: ReadonlySet<string>) {
  const counts: Record<string, number> = {}
  for (const record of records) {
    const status = unchecked.has(record.transactionId)
      ? 'could_not_check'
      : (record.receipt?.status ?? 'not_checked')
    counts[status] = (counts[status] ?? 0) + 1
  }
  return counts
}

const jobItemsTool = defineTool({
  name: 'job_items',
  title: 'Read the job: its items, specification and plan',
  description: `Return this lab's fixed research job: the title and specification to publish, the plan (provider, model and number of calls), the dataset's hash, and one item per paper with its prompt already assembled from the fixed prompt file and the dataset. Pass each item's prompt to paid_call exactly as given, with the job's provider and model. Free, read-only and local. ${REFUSALS_ARE_RESULTS}`,
  kind: 'read',
  input: noInput,
  run: async (_input, { config }) => {
    const job = await theJob(config)
    return {
      data: {
        title: job.settings.title,
        specification: job.specification,
        plan: [
          { provider: job.settings.provider, model: job.settings.model, calls: plannedCalls(job) },
        ],
        datasetHash: job.datasetHash,
        papers: job.papers.length,
        items: jobItems(job),
        afterItems:
          'When every item has been called, call synthesis_prompt with the grant ID and pass its prompt to paid_call for the last call of the plan.',
      },
    }
  },
})

const synthesisPromptTool = defineTool({
  name: 'synthesis_prompt',
  title: 'Assemble the synthesis prompt from the paid extractions',
  description: `Assemble the prompt for the job's last paid call, the synthesis, from the answers this grant's paid calls have returned so far. Only extractions that follow the four labelled lines are included; the rest are listed as excluded. Pass the prompt to paid_call exactly as given. Free, read-only and local. ${REFUSALS_ARE_RESULTS}`,
  kind: 'read',
  input: z.object({ grant_id: grantId }),
  run: async (input, { backend, config }) => {
    const job = await theJob(config)
    const calls = await loggedCalls(config, input.grant_id)
    const ledger = await backend.grantLedger(input.grant_id)
    const { records } = await loadRecords(config.recordsDir, paidIds(calls, ledger))
    const { rows, notes, synthesis } = jobRows(job, records, attemptsOf(calls))
    if (!synthesis || notes.length === 0) {
      throw new ToolsError(
        'request_invalid',
        'no paid extraction of this grant follows the four labelled lines, so there is nothing to synthesise',
      )
    }
    if (synthesis.prompt.length > SYNTHESIS_MAX_CHARS) {
      throw new ToolsError(
        'request_invalid',
        `the synthesis prompt would be ${synthesis.prompt.length} characters, over the ${SYNTHESIS_MAX_CHARS} that fit the model's context`,
      )
    }
    const price = unitPrice(ledger, job)
    return {
      data: {
        prompt: synthesis.prompt,
        provider: job.settings.provider,
        model: job.settings.model,
        maxUsdc: price === null ? null : formatUsdc(price),
        included: notes.map((note) => note.paperId),
        excluded: rows
          .filter((row) => !row.extraction)
          .map((row) => ({
            paperId: row.paper.id,
            why: row.answered ? 'unparsed answer' : (row.refusal ?? 'no answer'),
          })),
        characters: synthesis.prompt.length,
      },
    }
  },
})

const buildReportTool = defineTool({
  name: 'build_report',
  title: 'Build the grant’s report',
  description: `Build the self-contained HTML report of this grant's job from the dataset, the grant's local call records, the receipts and the grant's state at the policy signer: one row per paper with its extraction and payment, the synthesis, and the totals. It first waits briefly until the signer has counted every payment and checks each payment's receipt. Writes the report on this machine and returns its SHA-256, its public address if one is configured, and a summary. Call it after the last paid call and before post_result with from_report. Moves no money and posts nothing. ${REFUSALS_ARE_RESULTS}`,
  kind: 'read',
  input: z.object({ grant_id: grantId }),
  run: async (input, { backend, config }) => {
    const job = await theJob(config)
    const calls = await loggedCalls(config, input.grant_id)
    const { ledger, settled } = await settledLedger(
      backend,
      input.grant_id,
      calls.flatMap((call) => call.ids),
    )
    const ids = paidIds(calls, ledger)
    const receiptErrors = await checkReceipts(backend, config, ids)
    const { records, missing } = await loadRecords(config.recordsDir, ids)
    const attempts = attemptsOf(calls)
    const uncheckedReceipts = receiptErrors.map((entry) => entry.transactionId)
    const report = { job, grant: ledger, records, attempts, settled, uncheckedReceipts }
    const html = renderReport(report)
    const status = reportStatus(report)
    const written = await writeReport(config.reportsDir, input.grant_id, html)
    await writeReportInputs(config.reportsDir, {
      grant: ledger,
      attempts,
      transactionIds: ids,
      settled,
      uncheckedReceipts,
    })
    const { rows, synthesis } = jobRows(job, records, attempts)
    return {
      data: {
        grantId: input.grant_id,
        path: written.path,
        sha256: written.sha256,
        bytes: written.bytes,
        address: config.resultBaseUrl ? `${config.resultBaseUrl}/${input.grant_id}.html` : null,
        papers: rows.length,
        extracted: rows.filter((row) => row.extraction).length,
        unparsed: rows.filter((row) => !row.extraction && row.answered).length,
        withoutAnswer: rows.filter((row) => !row.answered).length,
        synthesis: synthesis?.answered ? 'answered' : 'missing',
        paidCalls: records.length,
        plannedCalls: plannedCalls(job),
        budgetUsdc: formatUsdc(ledger.budget),
        spentUsdc: formatUsdc(ledger.spent),
        unspentUsdc: formatUsdc(
          ledger.accepted > ledger.spent ? ledger.accepted - ledger.spent : 0n,
        ),
        receipts: receiptCounts(records, new Set(uncheckedReceipts)),
        recordsMissing: missing,
        settled,
        complete: status.complete,
        claim: status.claim,
        incomplete: status.incomplete,
        unmatchedReceipts: status.unmatched,
        uncountedPayments: status.uncounted,
        unrecordedPayments: status.unrecorded,
        receiptErrors,
      },
    }
  },
})

export const jobTools: readonly ToolSpec[] = [jobItemsTool, synthesisPromptTool, buildReportTool]
