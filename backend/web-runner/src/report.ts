import { escapeHtml, formatUsdc, hashscanUrl } from '@probono/tools'
import type { KeptCall } from './call-log.ts'
import type { GrantRecord } from './grant-index.ts'

const style = [
  'body{font-family:system-ui,sans-serif;max-width:60rem;margin:2rem auto;padding:0 1rem;color:#1a1a1a}',
  'h1{font-size:1.5rem}',
  'table{border-collapse:collapse;width:100%}',
  'th,td{border:1px solid #ccc;padding:.4rem;vertical-align:top;text-align:left}',
  'pre{white-space:pre-wrap;word-break:break-word;margin:0;font-family:ui-monospace,monospace}',
  'dl{display:grid;grid-template-columns:max-content 1fr;gap:.2rem 1rem}',
  'dt{font-weight:600}',
].join('')

function usdc(units: bigint): string {
  return `${formatUsdc(units)} USDC`
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`
}

function row(call: KeptCall, position: number): string {
  const answer =
    call.answer === null ? '<em>no answer</em>' : `<pre>${escapeHtml(call.answer)}</pre>`
  const payment = `<a href="${escapeHtml(hashscanUrl(call.transactionId))}">${escapeHtml(call.transactionId)}</a>`
  return [
    '<tr>',
    `<td>${position}</td>`,
    `<td>${escapeHtml(call.createdAt)}</td>`,
    `<td>${escapeHtml(call.providerName)}<br>${escapeHtml(call.model)}</td>`,
    `<td><pre>${escapeHtml(call.prompt)}</pre></td>`,
    `<td>${answer}</td>`,
    `<td>${escapeHtml(usdc(BigInt(call.amount)))}<br>${payment}</td>`,
    `<td>${escapeHtml(call.outcome)}<br>receipt ${escapeHtml(call.receipt.status)}</td>`,
    '</tr>',
  ].join('')
}

function callTable(calls: KeptCall[]): string {
  if (calls.length === 0) return '<p>No calls were made from this grant here.</p>'
  const head =
    '<tr><th>#</th><th>Made at</th><th>Provider and model</th><th>Prompt</th><th>Answer</th><th>Paid</th><th>Outcome</th></tr>'
  return `<table><thead>${head}</thead><tbody>${calls.map((call, at) => row(call, at + 1)).join('')}</tbody></table>`
}

export function renderCallReport(grant: GrantRecord, calls: KeptCall[]): string {
  const total = calls.reduce((sum, call) => sum + BigInt(call.amount), 0n)
  const matched = calls.filter((call) => call.receipt.status === 'matched').length
  const answered = calls.filter((call) => call.outcome === 'answered').length
  const title = `Probono grant report: ${grant.grantId}`
  return [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(title)}</title>`,
    `<style>${style}</style>`,
    '</head>',
    '<body>',
    `<h1>${escapeHtml(title)}</h1>`,
    '<dl>',
    `<dt>Lab</dt><dd>${escapeHtml(grant.labName)} (${escapeHtml(grant.labAccountId)})</dd>`,
    `<dt>Grant account</dt><dd>${escapeHtml(grant.accountId)}</dd>`,
    `<dt>Opened</dt><dd>${escapeHtml(grant.openedAt)}</dd>`,
    `<dt>Calls</dt><dd>${plural(calls.length, 'call')}, ${answered} answered</dd>`,
    `<dt>Paid in total</dt><dd>${escapeHtml(usdc(total))}</dd>`,
    `<dt>Receipts</dt><dd>${matched} of ${calls.length} receipts matched</dd>`,
    '</dl>',
    callTable(calls),
    '</body>',
    '</html>',
    '',
  ].join('\n')
}
