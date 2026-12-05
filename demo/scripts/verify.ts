import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { readTopic } from '@probono/shared'
import {
  formatUsdc,
  jobRows,
  loadJob,
  loadRecords,
  plannedCalls,
  readGrantLedger,
  readReportInputs,
  renderReport,
  sha256Hex,
} from '@probono/tools'
import { reportServer } from './serve.ts'
import {
  demoRoot,
  type Env,
  getJson,
  indexerUrl,
  mirrorUrl,
  need,
  recordsDir,
  reportsDir,
  signerUrl,
  stackEnv,
  waitFor,
} from './stack.ts'

export type Check = { name: string; ok: boolean; detail: string }

type IndexedPayment = { txId: string; status: string }

const hashscanLink = /https:\/\/hashscan\.io\/testnet\/transaction\/(0\.0\.[0-9]+-[0-9]+-[0-9]+)/g

export function linkedTransactions(html: string): string[] {
  return [...new Set([...html.matchAll(hashscanLink)].map((match) => match[1] ?? ''))].sort()
}

function sameSet(left: readonly string[], right: readonly string[]): boolean {
  const a = [...new Set(left)].sort()
  const b = [...new Set(right)].sort()
  return a.length === b.length && a.every((value, index) => value === b[index])
}

async function mirrorResult(transactionId: string): Promise<string> {
  const answer = await getJson<{ transactions?: { result?: string }[] }>(
    `${mirrorUrl}/api/v1/transactions/${transactionId}`,
  )
  return answer.transactions?.[0]?.result ?? 'not found'
}

export type VerifyOptions = { full: boolean; waitClose: boolean }

export async function verifyGrant(env: Env, grantId: string, options: VerifyOptions) {
  const checks: Check[] = []
  const check = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail })
  const job = await loadJob(demoRoot)
  const ledger = await readGrantLedger(signerUrl, grantId)
  const paymentIds = ledger.payments.map((entry) => entry.transactionId)
  const planned = plannedCalls(job)
  if (options.full) {
    check(
      'settled payments equal the plan',
      paymentIds.length === planned,
      `${paymentIds.length} of ${planned}`,
    )
    check(
      'spent equals the budget',
      ledger.spent === ledger.budget,
      `spent ${formatUsdc(ledger.spent)}, budget ${formatUsdc(ledger.budget)} USDC`,
    )
  } else {
    check(
      'fewer payments than planned',
      paymentIds.length < planned,
      `${paymentIds.length} of ${planned}`,
    )
  }
  check(
    'budget equals calls × unit price',
    ledger.plan.length === 1 &&
      ledger.plan[0]?.calls === planned &&
      ledger.budget === BigInt(planned) * (ledger.plan[0]?.unitPrice ?? -1n),
    `${ledger.plan[0]?.calls} × ${formatUsdc(ledger.plan[0]?.unitPrice ?? 0n)} = ${formatUsdc(ledger.budget)} USDC`,
  )
  const html = await readFile(join(reportsDir, `${grantId}.html`)).catch(() => null)
  if (!html) {
    check('a report was built', false, `no report for ${grantId} in ${reportsDir}`)
    return { grantId, account: ledger.account, state: ledger.state, checks, passed: false }
  }
  const reportHash = sha256Hex(html)
  const feed = await readTopic({ topicId: need(env, 'REQUEST_FEED_TOPIC_ID'), fromSequence: 1 })
  const result = feed.messages.find(
    (entry) => entry.message.type === 'grant.result' && entry.message.grantId === grantId,
  )?.message as { resultUri: string; resultHash: string } | undefined
  check('a result is posted', result !== undefined, result?.resultUri ?? 'none')
  check('the posted hash is the report file’s hash', result?.resultHash === reportHash, reportHash)
  if (result) {
    const server = await reportServer().catch(() => null)
    try {
      const fetched = Buffer.from(await (await fetch(result.resultUri)).arrayBuffer())
      check(
        'the bytes at the posted address have the posted hash',
        sha256Hex(fetched) === result.resultHash,
        `${fetched.length} bytes`,
      )
    } catch (error) {
      check('the bytes at the posted address have the posted hash', false, String(error))
    } finally {
      server?.close()
    }
  }
  const linked = linkedTransactions(html.toString('utf8'))
  check(
    'the report links exactly the grant’s payments',
    sameSet(linked, paymentIds),
    `${linked.length} linked`,
  )
  const results = await Promise.all(linked.map(async (id) => [id, await mirrorResult(id)] as const))
  const failed = results.filter(([, status]) => status !== 'SUCCESS')
  check(
    'every linked payment is SUCCESS on the Mirror Node',
    failed.length === 0,
    failed.length ? JSON.stringify(failed) : `${results.length} SUCCESS`,
  )
  const receipts = await readTopic({ topicId: need(env, 'RECEIPT_LOG_TOPIC_ID'), fromSequence: 1 })
  const receiptIds = new Set(
    receipts.messages.flatMap((entry) =>
      entry.message.type === 'usage.receipt' ? [entry.message.txId] : [],
    ),
  )
  const { records } = await loadRecords(recordsDir, paymentIds)
  const unmatched = records.filter(
    (record) => record.receipt?.status !== 'matched' || !receiptIds.has(record.transactionId),
  )
  check(
    'every payment has a matching receipt from the gateway',
    unmatched.length === 0 && records.length === paymentIds.length,
    `${records.length - unmatched.length} of ${paymentIds.length} matched`,
  )
  const indexed = await waitFor(
    'the indexer to list every payment as matched',
    async () => {
      const answer = await getJson<{ payments: IndexedPayment[] }>(
        `${indexerUrl}/grants/${grantId}/payments`,
      )
      const ok =
        sameSet(
          answer.payments.map((entry) => entry.txId),
          paymentIds,
        ) && answer.payments.every((entry) => entry.status === 'matched')
      return ok ? answer.payments : undefined
    },
    6 * 60_000,
    15_000,
  ).catch(() => null)
  check(
    'the indexer lists the same payments, all matched',
    indexed !== null,
    indexed ? `${indexed.length} matched` : 'not within 6 minutes',
  )
  const inputs = await readReportInputs(reportsDir, grantId)
  const rebuilt = renderReport({
    job,
    grant: inputs.grant,
    records: (await loadRecords(recordsDir, inputs.transactionIds)).records,
    attempts: inputs.attempts,
    settled: inputs.settled,
    uncheckedReceipts: inputs.uncheckedReceipts,
  })
  check(
    'a second build from the same inputs is byte-identical',
    Buffer.from(rebuilt, 'utf8').equals(html),
    sha256Hex(rebuilt),
  )
  const rows = jobRows(job, records, inputs.attempts)
  const parsed = rows.rows.filter((row) => row.extraction).length
  const unparsed = rows.rows.filter((row) => !row.extraction && row.answered).length
  if (options.waitClose) {
    const closed = await waitFor(
      'the signer to close the grant',
      async () => {
        const view = await readGrantLedger(signerUrl, grantId)
        return view.state === 'closed' ? view : undefined
      },
      10 * 60_000,
      10_000,
    ).catch(() => null)
    const unspent = ledger.accepted - ledger.spent
    check(
      'the signer closed the grant and returned the unspent amount',
      closed !== null && closed.refunded === unspent,
      closed
        ? `returned ${formatUsdc(closed.refunded)} of ${formatUsdc(unspent)} USDC unspent`
        : 'not closed within 10 minutes',
    )
  }
  return {
    grantId,
    account: ledger.account,
    budgetUsdc: formatUsdc(ledger.budget),
    spentUsdc: formatUsdc(ledger.spent),
    reportSha256: reportHash,
    resultUri: result?.resultUri ?? null,
    payments: paymentIds,
    extractions: { parsed, unparsed, withoutAnswer: rows.rows.length - parsed - unparsed },
    synthesis: rows.synthesis?.answered?.transactionId ?? null,
    checks,
    passed: checks.every((entry) => entry.ok),
  }
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { partial: { type: 'boolean' }, 'wait-close': { type: 'boolean' } },
  })
  const grantId = positionals[0]
  if (!grantId) throw new Error('usage: npm run verify -- <grant id> [--partial] [--wait-close]')
  const outcome = await verifyGrant(await stackEnv(), grantId, {
    full: values.partial !== true,
    waitClose: values['wait-close'] === true,
  })
  process.stdout.write(`${JSON.stringify(outcome, null, 2)}\n`)
  process.exitCode = outcome.passed ? 0 : 1
}
