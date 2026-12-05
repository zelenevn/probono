import type { GrantLedger } from './grant-ledger.ts'
import {
  type Extraction,
  extractionPrompt,
  type LiteratureJob,
  type Note,
  type Paper,
  parseExtraction,
  plannedCalls,
  promptHash,
  synthesisPrompt,
} from './literature-job.ts'
import { hashscanUrl } from './paid-call.ts'
import type { CallRecord } from './records.ts'
import { formatUsdc } from './usdc.ts'

export type Attempt = { promptSha256: string; ok: boolean | null; reason: string | null }

export type ReportInput = {
  job: LiteratureJob
  grant: GrantLedger
  records: readonly CallRecord[]
  attempts: readonly Attempt[]
  settled: boolean
  uncheckedReceipts: readonly string[]
}

export type ReportStatus = {
  complete: boolean
  settled: boolean
  confirmed: number
  unmatched: string[]
  uncounted: string[]
  unrecorded: string[]
  claim: string
  incomplete: string | null
}

export type CallGroup = {
  prompt: string
  calls: CallRecord[]
  answered: CallRecord | null
  refusal: string | null
}

export type PaperRow = CallGroup & { paper: Paper; extraction: Extraction | null }

export type JobRows = {
  rows: PaperRow[]
  notes: Note[]
  synthesis: CallGroup | null
  others: CallRecord[]
}

function byTime(left: CallRecord, right: CallRecord): number {
  if (left.paidAt !== right.paidAt) return left.paidAt < right.paidAt ? -1 : 1
  return left.transactionId < right.transactionId
    ? -1
    : left.transactionId > right.transactionId
      ? 1
      : 0
}

function sentPrompt(record: CallRecord): string | null {
  const [only, ...rest] = record.request.messages
  return only && rest.length === 0 && only.role === 'user' ? only.content : null
}

function refusalFor(prompt: string, attempts: readonly Attempt[]): string | null {
  const hash = promptHash(prompt)
  const refused = attempts.filter(
    (attempt) => attempt.promptSha256 === hash && attempt.ok === false,
  )
  return refused.at(-1)?.reason ?? null
}

function group(
  prompt: string,
  model: string,
  records: readonly CallRecord[],
  attempts: readonly Attempt[],
  used: Set<string>,
): CallGroup {
  const calls = records.filter(
    (record) => record.request.model === model && sentPrompt(record) === prompt,
  )
  for (const call of calls) used.add(call.transactionId)
  const answered =
    calls.findLast((call) => call.outcome === 'answered' && call.answer !== null) ?? null
  return {
    prompt,
    calls,
    answered,
    refusal: calls.length === 0 ? refusalFor(prompt, attempts) : null,
  }
}

export function jobRows(
  job: LiteratureJob,
  records: readonly CallRecord[],
  attempts: readonly Attempt[],
): JobRows {
  const ordered = [...records].sort(byTime)
  const used = new Set<string>()
  const { model } = job.settings
  const rows = job.papers.map((paper) => {
    const calls = group(extractionPrompt(job, paper), model, ordered, attempts, used)
    const extraction = calls.answered?.answer ? parseExtraction(calls.answered.answer) : null
    return { ...calls, paper, extraction }
  })
  const notes = rows.flatMap((row) =>
    row.extraction ? [{ paperId: row.paper.id, extraction: row.extraction }] : [],
  )
  const synthesis =
    notes.length > 0 ? group(synthesisPrompt(job, notes), model, ordered, attempts, used) : null
  const others = ordered.filter((record) => !used.has(record.transactionId))
  return { rows, notes, synthesis, others }
}

const escapes: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (character) => escapes[character] ?? character)
}

function link(href: string, text: string): string {
  return `<a href="${escapeHtml(href)}">${escapeHtml(text)}</a>`
}

function usdc(units: bigint): string {
  return `${formatUsdc(units)} USDC`
}

function receiptText(record: CallRecord, unchecked: ReadonlySet<string>): string {
  if (unchecked.has(record.transactionId)) return 'receipt could not be checked'
  const receipt = record.receipt
  if (!receipt) return 'receipt not checked'
  if (receipt.status === 'mismatched')
    return `receipt mismatched (${receipt.mismatches.join(', ')})`
  return `receipt ${receipt.status}`
}

type Context = { grant: GrantLedger; unchecked: ReadonlySet<string> }

function isMatched(record: CallRecord, unchecked: ReadonlySet<string>): boolean {
  return record.receipt?.status === 'matched' && !unchecked.has(record.transactionId)
}

function paymentCell(records: readonly CallRecord[], context: Context): string {
  if (records.length === 0) return '<td class="payment">none</td>'
  const counted = new Set(context.grant.payments.map((entry) => entry.transactionId))
  const lines = records.map((record) => {
    const notes = [usdc(BigInt(record.amount)), receiptText(record, context.unchecked)]
    if (!counted.has(record.transactionId)) notes.push('not counted by the signer')
    if (record.outcome !== 'answered') notes.push(`outcome ${record.outcome}`)
    const status = isMatched(record, context.unchecked) ? 'ok' : 'warn'
    return `<div class="${status}">${link(hashscanUrl(record.transactionId), record.transactionId)}<br>${escapeHtml(notes.join(' · '))}</div>`
  })
  return `<td class="payment">${lines.join('')}</td>`
}

function missingAnswer(row: CallGroup): string {
  if (row.calls.length > 0) {
    const last = row.calls.at(-1)
    const reason = last?.providerReason ?? last?.mirrorError ?? last?.outcome ?? 'unknown'
    return `Paid, but no answer came back (${reason}).`
  }
  if (row.refusal) return `No answer: the paid call was refused (${row.refusal}).`
  return 'No answer: no paid call was made for this paper.'
}

function extractionCells(row: PaperRow): string {
  if (row.extraction) {
    const { question, method, finding, evidence } = row.extraction
    return [question, method, finding, evidence]
      .map((value) => `<td>${escapeHtml(value)}</td>`)
      .join('')
  }
  if (row.answered?.answer !== undefined && row.answered?.answer !== null) {
    return `<td colspan="4" class="unparsed"><strong>Unparsed:</strong> the answer does not follow the four labelled lines and is shown exactly as the model returned it.<pre>${escapeHtml(row.answered.answer)}</pre></td>`
  }
  return `<td colspan="4" class="failed">${escapeHtml(missingAnswer(row))}</td>`
}

function paperRow(row: PaperRow, index: number, context: Context): string {
  const paper = row.paper
  return [
    '<tr>',
    `<td>${index + 1}</td>`,
    `<td class="paper">${link(paper.link, paper.id)}<br>${escapeHtml(paper.title)}</td>`,
    extractionCells(row),
    paymentCell(row.calls, context),
    '</tr>',
  ].join('')
}

const citedId = /\[([0-9]{4}\.[0-9]{4,5}v[0-9]+)\]/g

export function citationNote(answer: string, notes: readonly Note[]): string {
  const cited = [...new Set([...answer.matchAll(citedId)].map((match) => match[1] ?? ''))]
  const known = new Set(notes.map((note) => note.paperId))
  const outside = cited.filter((id) => !known.has(id))
  const inside = cited.length - outside.length
  const count = `The synthesis cites ${inside} of the ${notes.length} papers in its notes.`
  return outside.length === 0
    ? count
    : `${count} It also cites ${outside.join(', ')}, which ${outside.length === 1 ? 'is' : 'are'} not among them.`
}

function missingSynthesis(synthesis: CallGroup): string {
  if (synthesis.calls.length > 0) return missingAnswer(synthesis)
  if (synthesis.refusal) return `No synthesis: its paid call was refused (${synthesis.refusal}).`
  return 'No synthesis: no paid call was made for it.'
}

function synthesisSection(synthesis: CallGroup | null, notes: readonly Note[], context: Context) {
  const heading = '<section><h2>Synthesis</h2>'
  if (!synthesis) {
    return `${heading}<p class="failed">No synthesis: no extraction followed the four labelled lines, so there was nothing to synthesise.</p></section>`
  }
  const answer = synthesis.answered?.answer
  const body = answer
    ? [
        `<p class="note">Written by the model from the ${notes.length} extractions that follow the four labelled lines, shown exactly as returned.</p>`,
        `<p class="answer">${escapeHtml(answer)}</p>`,
        `<p class="note">${escapeHtml(citationNote(answer, notes))}</p>`,
      ].join('')
    : `<p class="failed">${escapeHtml(missingSynthesis(synthesis))}</p>`
  return [
    heading,
    body,
    `<table><tbody><tr><th>Payment</th>${paymentCell(synthesis.calls, context)}</tr></tbody></table>`,
    '</section>',
  ].join('')
}

function othersSection(others: readonly CallRecord[], context: Context): string {
  if (others.length === 0) return ''
  const rows = others.map((record) => `<tr>${paymentCell([record], context)}</tr>`).join('')
  return `<section><h2>Other payments from this grant</h2><p class="note">Paid calls whose prompt is not one of this job's prompts.</p><table><tbody>${rows}</tbody></table></section>`
}

function definition(term: string, value: string): string {
  return `<dt>${escapeHtml(term)}</dt><dd>${value}</dd>`
}

function planText(grant: GrantLedger): string {
  if (grant.plan.length === 0) return 'not published'
  return grant.plan
    .map(
      (line) =>
        `${line.calls} calls of ${line.model} from ${line.provider} at ${usdc(line.unitPrice)} each`,
    )
    .join('; ')
}

const scienceCaveat =
  'It does not show that the extractions or the synthesis are correct, or that the summary is good science: they are the unreviewed output of a small language model.'

export const reportClaim = `This report shows what the grant’s money bought and that every part of it was paid for and recorded on the Hedera testnet ledger. ${scienceCaveat}`

function payments(count: number, verb: 'has' | 'was'): string {
  const plural = { has: 'have', was: 'were' }[verb]
  return `${count} ${count === 1 ? 'payment' : 'payments'} ${count === 1 ? verb : plural}`
}

export function reportStatus(input: ReportInput): ReportStatus {
  const counted = new Set(input.grant.payments.map((entry) => entry.transactionId))
  const recorded = new Set(input.records.map((record) => record.transactionId))
  const unchecked = new Set(input.uncheckedReceipts)
  const byId = [...input.records].sort((left, right) =>
    left.transactionId < right.transactionId
      ? -1
      : left.transactionId > right.transactionId
        ? 1
        : 0,
  )
  const unmatched = byId
    .filter((record) => !isMatched(record, unchecked))
    .map((r) => r.transactionId)
  const uncounted = byId
    .filter((record) => !counted.has(record.transactionId))
    .map((r) => r.transactionId)
  const unrecorded = [...counted].filter((id) => !recorded.has(id)).sort()
  const confirmed = byId.filter(
    (record) => isMatched(record, unchecked) && counted.has(record.transactionId),
  ).length
  const complete =
    input.settled && unmatched.length === 0 && uncounted.length === 0 && unrecorded.length === 0
  const gaps = [
    unmatched.length > 0 ? `${payments(unmatched.length, 'has')} no matched receipt` : null,
    uncounted.length > 0 ? `${payments(uncounted.length, 'was')} not counted by the signer` : null,
    unrecorded.length > 0
      ? `${payments(unrecorded.length, 'was')} counted by the signer but ${unrecorded.length === 1 ? 'has' : 'have'} no local record`
      : null,
    input.settled ? null : 'the signer had not settled every payment when the report was built',
  ].filter((gap): gap is string => gap !== null)
  const claim = complete
    ? reportClaim
    : `This report shows what the grant’s money bought, but only ${confirmed} of its ${input.records.length} paid calls are confirmed as paid, counted by the signer and matched by a receipt: ${gaps.join('; ')}. ${scienceCaveat}`
  const incompleteParts = [
    input.settled ? null : 'The signer had not settled every payment when this report was built.',
    unrecorded.length > 0
      ? `${unrecorded.length} ${unrecorded.length === 1 ? 'payment' : 'payments'} the signer counted ${unrecorded.length === 1 ? 'has' : 'have'} no local record, so ${unrecorded.length === 1 ? 'it is' : 'they are'} missing from the tables below.`
      : null,
  ].filter((part): part is string => part !== null)
  return {
    complete,
    settled: input.settled,
    confirmed,
    unmatched,
    uncounted,
    unrecorded,
    claim,
    incomplete: incompleteParts.length > 0 ? incompleteParts.join(' ') : null,
  }
}

const style = [
  'body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;color:#1d1d1f;background:#fafafa;line-height:1.45}',
  'main{max-width:1200px;margin:0 auto;padding:24px}',
  'h1{font-size:1.6rem;margin:0 0 8px}',
  'h2{font-size:1.2rem;margin:28px 0 8px}',
  '.claim{background:#fff6d6;border:1px solid #e6cf7a;padding:12px 14px;border-radius:6px}',
  'dl{display:grid;grid-template-columns:max-content 1fr;gap:4px 16px;margin:0}',
  'dt{font-weight:600}dd{margin:0;overflow-wrap:anywhere}',
  'table{border-collapse:collapse;width:100%;background:#fff;font-size:.9rem}',
  'th,td{border:1px solid #d8d8dc;padding:6px 8px;vertical-align:top;text-align:left}',
  'th{background:#f0f0f3}',
  'td.payment{font-family:ui-monospace,Menlo,monospace;font-size:.78rem;min-width:220px;overflow-wrap:anywhere}',
  'td.paper{min-width:180px}',
  '.unparsed{background:#fff3e8}.failed{background:#fdecec}',
  '.warn{color:#8a4b00}',
  'pre{white-space:pre-wrap;margin:6px 0 0;font-size:.8rem}',
  '.answer{white-space:pre-wrap;background:#fff;border:1px solid #d8d8dc;padding:12px;border-radius:6px}',
  '.note{color:#55555a;font-size:.88rem}',
].join('')

export function renderReport(input: ReportInput): string {
  const { job, grant } = input
  const { rows, notes, synthesis, others } = jobRows(job, input.records, input.attempts)
  const paid = input.records.reduce((sum, record) => sum + BigInt(record.amount), 0n)
  const unspent = grant.accepted > grant.spent ? grant.accepted - grant.spent : 0n
  const parsed = rows.filter((row) => row.extraction).length
  const unparsed = rows.filter((row) => !row.extraction && row.answered).length
  const unanswered = rows.length - parsed - unparsed
  const title = job.settings.title
  const status = reportStatus(input)
  const context: Context = { grant, unchecked: new Set(input.uncheckedReceipts) }
  const incompleteRows = status.incomplete
    ? [`<tr><th>Incomplete at build time</th><td>${escapeHtml(status.incomplete)}</td></tr>`]
    : []
  const accountLink = link(`https://hashscan.io/testnet/account/${grant.account}`, grant.account)
  return [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(title)} · ${escapeHtml(grant.grantId)}</title>`,
    `<style>${style}</style>`,
    '</head>',
    '<body>',
    '<main>',
    `<h1>${escapeHtml(title)}</h1>`,
    `<p class="claim">${escapeHtml(status.claim)}</p>`,
    '<section><h2>What the grant was for</h2><dl>',
    definition('Grant', escapeHtml(grant.grantId)),
    definition('Grant account', accountLink),
    definition(
      'Job',
      escapeHtml(
        `A literature summary of ${job.papers.length} arXiv abstracts on ${job.topic.toLowerCase()}: one paid call per abstract extracts its question, method, main finding and the evidence that finding rests on, and one more paid call writes a synthesis that cites the papers by ID.`,
      ),
    ),
    definition('Dataset', escapeHtml(`${job.papers.length} papers, SHA-256 ${job.datasetHash}`)),
    definition('Plan', escapeHtml(planText(grant))),
    definition('Budget', escapeHtml(usdc(grant.budget))),
    '</dl></section>',
    '<section><h2>What it cost</h2><table><tbody>',
    `<tr><th>Budget</th><td>${escapeHtml(usdc(grant.budget))}</td></tr>`,
    `<tr><th>Funded by donors</th><td>${escapeHtml(usdc(grant.accepted))}</td></tr>`,
    `<tr><th>Spent, as the policy signer counts it</th><td>${escapeHtml(usdc(grant.spent))}</td></tr>`,
    `<tr><th>Paid calls in this report</th><td>${escapeHtml(`${input.records.length} of ${plannedCalls(job)} planned, ${usdc(paid)} in total`)}</td></tr>`,
    `<tr><th>Unspent, returned to donors when the grant closes</th><td>${escapeHtml(usdc(unspent))}</td></tr>`,
    `<tr><th>Returned so far</th><td>${escapeHtml(usdc(grant.refunded))}</td></tr>`,
    `<tr><th>Extractions</th><td>${escapeHtml(`${parsed} follow the four labelled lines, ${unparsed} unparsed, ${unanswered} without an answer`)}</td></tr>`,
    ...incompleteRows,
    '</tbody></table></section>',
    synthesisSection(synthesis, notes, context),
    '<section><h2>Evidence</h2>',
    '<p class="note">One row per paper. The four items are the model’s answer to that paper’s paid call; the last column is the payment for it on the ledger.</p>',
    '<table><thead><tr><th>#</th><th>Paper</th><th>Question</th><th>Method</th><th>Main finding</th><th>Evidence</th><th>Payment</th></tr></thead><tbody>',
    ...rows.map((row, index) => paperRow(row, index, context)),
    '</tbody></table></section>',
    othersSection(others, context),
    '<section><h2>Sources and checks</h2>',
    `<p>${escapeHtml(`Abstracts: ${job.source}. ${job.terms}.`)}</p>`,
    '<p>Each payment links to its transaction on HashScan, where the transfer from the grant account to the provider can be seen. A matched receipt means the provider’s signed usage receipt on the receipt topic agrees with the request sent, the answer received and the amount paid; missing means none was found when this report was built.</p>',
    '</section>',
    '</main>',
    '</body>',
    '</html>',
    '',
  ].join('\n')
}
