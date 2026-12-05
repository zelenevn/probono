import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { GrantLedger } from './grant-ledger.ts'
import {
  extractionPrompt,
  type LiteratureJob,
  parseJob,
  promptHash,
  synthesisPrompt,
} from './literature-job.ts'
import type { CallRecord } from './records.ts'
import { escapeHtml, jobRows, type ReportInput, renderReport, reportClaim } from './report.ts'

const paper = (id: string, title: string, abstract: string) => ({
  id,
  title,
  authors: ['A. Author'],
  published: '2026-01-02',
  link: `https://arxiv.org/abs/${id}`,
  abstract,
})

function jobWith(papers: ReturnType<typeof paper>[]): LiteratureJob {
  const dataset = new TextEncoder().encode(
    JSON.stringify({ topic: 'Test topic', source: 'arXiv API', terms: 'CC0 1.0', papers }),
  )
  const hash = createHash('sha256').update(dataset).digest('hex')
  return parseJob({
    settings: JSON.stringify({
      title: 'Literature summary',
      provider: 'provider.providers.probono.eth',
      model: 'llama3.2:3b',
      seed: 0,
    }),
    dataset,
    extraction: 'Paper {{id}}: {{title}}\n{{abstract}}\nAnswer in four lines.',
    synthesis: 'Notes on {{count}} papers about {{topic}}:\n{{notes}}\nWrite a paragraph.',
    specification: `The dataset has SHA-256 ${hash}.`,
  })
}

const job = jobWith([
  paper('2601.00001v1', 'First paper', 'We ask one thing.'),
  paper('2601.00002v2', 'Second paper', 'We ask another thing.'),
])

function render(
  input: Omit<ReportInput, 'settled' | 'uncheckedReceipts'> & Partial<ReportInput>,
): string {
  return renderReport({ settled: true, uncheckedReceipts: [], ...input })
}

const fourLines = (name: string) =>
  `QUESTION: What does ${name} ask?\nMETHOD: A model.\nFINDING: It works.\nEVIDENCE: not stated in the abstract.`

let sequence = 0

function record(
  prompt: string,
  answer: string | null,
  overrides: Partial<CallRecord> = {},
): CallRecord {
  sequence += 1
  const transactionId = `0.0.7162784-1796471${String(sequence).padStart(3, '0')}-000000001`
  return {
    transactionId,
    outcome: 'answered',
    endpoint: 'http://127.0.0.1:8083/v1/chat/completions',
    request: {
      model: 'llama3.2:3b',
      template: 'chatml',
      messages: [{ role: 'user', content: prompt }],
      seed: 0,
      temperature: 0,
      maxTokens: 256,
    },
    answer,
    reqHash: 'a'.repeat(64),
    resHash: 'b'.repeat(64),
    amount: '1000',
    asset: '0.0.429274',
    payTo: '0.0.11744727',
    providerReason: null,
    mirrorError: null,
    paidAt: `2026-12-05T12:00:${String(sequence).padStart(2, '0')}.000Z`,
    receipt: {
      status: 'matched',
      checkedAt: '2026-12-05T12:05:00.000Z',
      sequenceNumber: sequence,
      mismatches: [],
    },
    ...overrides,
  }
}

function ledger(records: readonly CallRecord[], overrides: Partial<GrantLedger> = {}): GrantLedger {
  const spent = records.reduce((sum, entry) => sum + BigInt(entry.amount), 0n)
  return {
    grantId: 'grant-0123456789abcdef',
    account: '0.0.9001',
    state: 'active',
    title: 'Literature summary',
    budget: 3000n,
    plan: [
      {
        provider: 'provider.providers.probono.eth',
        model: 'llama3.2:3b',
        calls: 3,
        unitPrice: 1000n,
      },
    ],
    accepted: 3000n,
    spent,
    refunded: 0n,
    reserved: 0n,
    payments: records.map((entry) => ({
      transactionId: entry.transactionId,
      amount: BigInt(entry.amount),
    })),
    ...overrides,
  }
}

function paperAt(index: number) {
  const found = job.papers[index]
  if (!found) throw new Error(`the test job has no paper ${index + 1}`)
  return found
}

const first = paperAt(0)
const second = paperAt(1)

function completeRecords(): CallRecord[] {
  const one = record(extractionPrompt(job, first), fourLines('one'))
  const two = record(extractionPrompt(job, second), fourLines('two'))
  const notes = jobRows(job, [one, two], []).notes
  const synthesis = record(
    synthesisPrompt(job, notes),
    'Both papers [2601.00001v1] [2601.00002v2] work.',
  )
  return [one, two, synthesis]
}

describe('renderReport', () => {
  it('reports a complete job: every paper, the synthesis, every payment and the totals', () => {
    const records = completeRecords()
    const html = render({ job, grant: ledger(records), records, attempts: [] })
    for (const entry of records) {
      expect(html).toContain(`https://hashscan.io/testnet/transaction/${entry.transactionId}`)
    }
    expect(html).toContain('<a href="https://arxiv.org/abs/2601.00001v1">2601.00001v1</a>')
    expect(html).toContain('<a href="https://arxiv.org/abs/2601.00002v2">2601.00002v2</a>')
    expect(html).toContain('<td>What does one ask?</td>')
    expect(html).toContain('Both papers [2601.00001v1] [2601.00002v2] work.')
    expect(html).toContain('3 of 3 planned, 0.003 USDC in total')
    expect(html).toContain('2 follow the four labelled lines, 0 unparsed, 0 without an answer')
    expect(html).toContain(escapeHtml(reportClaim))
    expect(html).toContain('receipt matched')
    expect(html).not.toMatch(/<script|<link|src=|@import|url\(/)
  })

  it('shows a refused call in its row with the reason, and the unspent amount', () => {
    const one = record(extractionPrompt(job, first), fourLines('one'))
    const attempts = [
      {
        promptSha256: promptHash(extractionPrompt(job, second)),
        ok: false,
        reason: 'session_call_ceiling',
      },
    ]
    const html = render({ job, grant: ledger([one]), records: [one], attempts })
    expect(html).toContain('No answer: the paid call was refused (session_call_ceiling).')
    expect(html).toContain('No synthesis: no paid call was made for it.')
    expect(html).not.toContain('Written by the model')
    expect(html).toContain(
      '<tr><th>Unspent, returned to donors when the grant closes</th><td>0.002 USDC</td></tr>',
    )
  })

  it('shows a paid call that brought no answer, with its reason', () => {
    const failed = record(extractionPrompt(job, first), null, {
      outcome: 'paid_but_no_answer',
      providerReason: 'provider timed out',
      resHash: null,
    })
    const html = render({ job, grant: ledger([failed]), records: [failed], attempts: [] })
    expect(html).toContain('Paid, but no answer came back (provider timed out).')
    expect(html).toContain('outcome paid_but_no_answer')
    expect(html).toContain('No answer: no paid call was made for this paper.')
  })

  it('shows an answer that does not follow the four lines exactly as returned, marked unparsed', () => {
    const loose = '**Question**: something\nMethod - other'
    const one = record(extractionPrompt(job, first), loose)
    const html = render({ job, grant: ledger([one]), records: [one], attempts: [] })
    expect(html).toContain('<strong>Unparsed:</strong>')
    expect(html).toContain('<pre>**Question**: something\nMethod - other</pre>')
    expect(html).toContain('0 follow the four labelled lines, 1 unparsed, 1 without an answer')
    expect(html).toContain('No synthesis')
  })

  it('marks a payment without a receipt and one the signer has not counted', () => {
    const [one, two, synthesis] = completeRecords()
    if (!one || !two || !synthesis) throw new Error('three records expected')
    const unchecked = { ...one, receipt: undefined }
    const missing = {
      ...two,
      receipt: { status: 'missing' as const, checkedAt: 'x', sequenceNumber: null, mismatches: [] },
    }
    const records = [unchecked, missing, synthesis]
    const grant = ledger(records, {
      payments: [{ transactionId: one.transactionId, amount: 1000n }],
    })
    const html = render({ job, grant, records, attempts: [] })
    expect(html).toContain('receipt not checked')
    expect(html).toContain('receipt missing · not counted by the signer')
  })

  it('escapes text from the model and from the dataset', () => {
    const hostile = jobWith([
      paper('2601.00003v1', 'Title <script>alert(1)</script> & "x"', 'Abstract.'),
    ])
    const [only] = hostile.papers
    if (!only) throw new Error('one paper expected')
    const answer = `QUESTION: <img src=x onerror=alert(1)>\nMETHOD: a & b\nFINDING: "quoted" 'single'\nEVIDENCE: </td></tr>`
    const one = record(extractionPrompt(hostile, only), answer)
    const html = render({ job: hostile, grant: ledger([one]), records: [one], attempts: [] })
    expect(html).not.toContain('<script>alert')
    expect(html).not.toContain('<img')
    expect(html).toContain('Title &lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;x&quot;')
    expect(html).toContain('<td>&lt;img src=x onerror=alert(1)&gt;</td>')
    expect(html).toContain('<td>&quot;quoted&quot; &#39;single&#39;</td>')
    expect(html).toContain('<td>&lt;/td&gt;&lt;/tr&gt;</td>')
  })

  it('gives byte-identical output for the same inputs, whatever order the records come in', () => {
    const records = completeRecords()
    const grant = ledger(records)
    const once = render({ job, grant, records, attempts: [] })
    const again = render({ job, grant, records: [...records].reverse(), attempts: [] })
    expect(Buffer.from(again)).toEqual(Buffer.from(once))
  })

  it('says how many papers the synthesis cites and names cited IDs that are not in its notes', () => {
    const one = record(extractionPrompt(job, first), fourLines('one'))
    const two = record(extractionPrompt(job, second), fourLines('two'))
    const notes = jobRows(job, [one, two], []).notes
    const synthesis = record(
      synthesisPrompt(job, notes),
      'Both work [2601.00001v1] [2509.99999v1].',
    )
    const records = [one, two, synthesis]
    const html = render({ job, grant: ledger(records), records, attempts: [] })
    expect(html).toContain(
      'The synthesis cites 1 of the 2 papers in its notes. It also cites 2509.99999v1, which is not among them.',
    )
    expect(html).toContain('Both work [2601.00001v1] [2509.99999v1].')
  })

  it('weakens the claim when a payment has no matched receipt', () => {
    const [one, two, synthesis] = completeRecords()
    if (!one || !two || !synthesis) throw new Error('three records expected')
    const missing = {
      ...two,
      receipt: { status: 'missing' as const, checkedAt: 'x', sequenceNumber: null, mismatches: [] },
    }
    const records = [one, missing, synthesis]
    const html = render({ job, grant: ledger(records), records, attempts: [] })
    expect(html).not.toContain(escapeHtml(reportClaim))
    expect(html).toContain(
      escapeHtml(
        'This report shows what the grant’s money bought, but only 2 of its 3 paid calls are confirmed as paid, counted by the signer and matched by a receipt: 1 payment has no matched receipt.',
      ),
    )
    expect(html).not.toContain('Incomplete at build time')
  })

  it('weakens the claim and says so in the costs when the signer did not count a payment', () => {
    const records = completeRecords()
    const [one] = records
    if (!one) throw new Error('a record expected')
    const counted = records
      .slice(1)
      .map((entry) => ({ transactionId: entry.transactionId, amount: 1000n }))
    const extra = { transactionId: '0.0.7162784-1796479999-000000009', amount: 1000n }
    const grant = ledger(records, { payments: [...counted, extra] })
    const html = render({ job, grant, records, attempts: [], settled: false })
    expect(html).toContain(
      escapeHtml(
        'but only 2 of its 3 paid calls are confirmed as paid, counted by the signer and matched by a receipt: 1 payment was not counted by the signer; 1 payment was counted by the signer but has no local record; the signer had not settled every payment when the report was built.',
      ),
    )
    expect(html).toContain(
      '<tr><th>Incomplete at build time</th><td>The signer had not settled every payment when this report was built. 1 payment the signer counted has no local record, so it is missing from the tables below.</td></tr>',
    )
  })

  it('says a receipt could not be checked when every check errored', () => {
    const records = completeRecords()
    const [one] = records
    if (!one) throw new Error('a record expected')
    const html = render({
      job,
      grant: ledger(records),
      records,
      attempts: [],
      uncheckedReceipts: [one.transactionId],
    })
    expect(html).toContain('receipt could not be checked')
    expect(html).toContain('1 payment has no matched receipt')
  })

  it('lists a payment from the grant whose prompt belongs to no paper', () => {
    const stray = record('Some other prompt', 'Some answer')
    const html = render({ job, grant: ledger([stray]), records: [stray], attempts: [] })
    expect(html).toContain('Other payments from this grant')
    expect(html).toContain(stray.transactionId)
  })
})
