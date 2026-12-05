import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ToolsError } from './errors.ts'
import { type GrantLedger, grantLedgerFrom } from './grant-ledger.ts'
import { extractionPrompt, loadJob, promptHash } from './literature-job.ts'
import type { CallRecord } from './records.ts'
import { renderReport } from './report.ts'
import { readReportInputs, writeReportInputs } from './report-files.ts'

const GRANT = 'grant-0123456789abcdef'
const PAID = '0.0.7162784-1796471001-000000001'
const demo = join(import.meta.dirname, '..', '..', '..', 'demo')

const grant: GrantLedger = {
  grantId: GRANT,
  account: '0.0.9001',
  state: 'active',
  title: null,
  budget: 21_000n,
  plan: [
    {
      provider: 'provider.providers.probono.eth',
      model: 'llama3.2:3b',
      calls: 21,
      unitPrice: 1000n,
    },
  ],
  accepted: 21_000n,
  spent: 1000n,
  refunded: 0n,
  reserved: 0n,
  payments: [{ transactionId: PAID, amount: 1000n }],
}

async function folder(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'probono-report-'))
}

async function rejection(run: () => Promise<unknown>): Promise<string> {
  try {
    await run()
  } catch (error) {
    return error instanceof ToolsError ? `${error.reason}: ${error.detail}` : String(error)
  }
  return 'resolved'
}

describe('the report inputs snapshot', () => {
  it('reads back exactly what was written, so a rebuild gives the same bytes', async () => {
    const job = await loadJob(demo)
    const [paper, other] = job.papers
    if (!paper || !other) throw new Error('the demo job needs two papers')
    const record: CallRecord = {
      transactionId: PAID,
      outcome: 'answered',
      endpoint: 'http://127.0.0.1:8083/v1/chat/completions',
      request: {
        model: job.settings.model,
        template: 'chatml',
        messages: [{ role: 'user', content: extractionPrompt(job, paper) }],
        seed: 0,
        temperature: 0,
        maxTokens: 256,
      },
      answer: 'QUESTION: q\nMETHOD: m\nFINDING: f\nEVIDENCE: e',
      reqHash: 'a'.repeat(64),
      resHash: 'b'.repeat(64),
      amount: '1000',
      asset: '0.0.429274',
      payTo: '0.0.11744727',
      providerReason: null,
      mirrorError: null,
      paidAt: '2026-12-05T12:00:00.000Z',
      receipt: { status: 'matched', checkedAt: 'x', sequenceNumber: 3, mismatches: [] },
    }
    const inputs = {
      grant,
      attempts: [
        {
          promptSha256: promptHash(extractionPrompt(job, other)),
          ok: false,
          reason: 'session_call_ceiling',
        },
      ],
      transactionIds: [PAID],
      settled: false,
      uncheckedReceipts: [PAID],
    }
    const directory = await folder()
    await writeReportInputs(directory, inputs)
    const read = await readReportInputs(directory, GRANT)
    expect(read).toEqual(inputs)
    const before = renderReport({ job, records: [record], ...inputs })
    const after = renderReport({ job, records: [record], ...read })
    expect(Buffer.from(after)).toEqual(Buffer.from(before))
  })

  it.each([
    ['attempts is missing', { attempts: undefined }, 'attempts is missing or not a list'],
    ['attempts is not a list', { attempts: {} }, 'attempts is missing or not a list'],
    [
      'an attempt is malformed',
      { attempts: [{ promptSha256: 'x', ok: 'yes', reason: null }] },
      'attempts[0] is not an attempt',
    ],
    [
      'transactionIds is missing',
      { transactionIds: undefined },
      'transactionIds is missing or not a list',
    ],
    [
      'a transaction ID is malformed',
      { transactionIds: ['nope'] },
      'transactionIds[0] is not a transaction ID',
    ],
  ])('fails with a clear error when %s', async (_name, change, message) => {
    const directory = await folder()
    await writeReportInputs(directory, {
      grant,
      attempts: [],
      transactionIds: [PAID],
      settled: true,
      uncheckedReceipts: [],
    })
    const path = join(directory, `${GRANT}.inputs.json`)
    const snapshot = { ...JSON.parse(await readFile(path, 'utf8')), ...change }
    await writeFile(path, JSON.stringify(snapshot))
    expect(await rejection(() => readReportInputs(directory, GRANT))).toBe(
      `config_invalid: the report inputs ${path}: ${message}`,
    )
  })
})

describe('grantLedgerFrom', () => {
  const answer = {
    grantId: GRANT,
    account: '0.0.9001',
    state: 'active',
    terms: { budget: '21000', plan: [] },
    accepted: '21000',
    spent: '0',
  }

  it.each([
    ['missing', undefined],
    ['not a list', { transactionId: PAID }],
  ])('fails when payments is %s instead of reading it as no payments', async (_name, payments) => {
    expect(await rejection(async () => grantLedgerFrom({ ...answer, payments }, GRANT))).toBe(
      `signer_error: the signer's answer to GET /grants/${GRANT} has no valid payments list`,
    )
  })
})
