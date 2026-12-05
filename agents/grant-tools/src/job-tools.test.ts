import { createHash } from 'node:crypto'
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { GrantResult } from '@probono/shared'
import {
  type CallRecord,
  extractionPrompt,
  loadJob,
  promptHash,
  saveCallRecord,
} from '@probono/tools'
import { describe, expect, it } from 'vitest'
import { GRANT_ID, ledger, PAY_TX, testRuntime } from '../test/fakes.ts'
import type { Backend } from './backend.ts'
import { labTools } from './lab-tools.ts'
import { callTool } from './tools.ts'

const demo = join(import.meta.dirname, '..', '..', '..', 'demo')
const BASE = 'https://reports.example.org/grants'

async function fixture(answer: string, options: { config?: Record<string, unknown> } = {}) {
  const job = await loadJob(demo)
  const [first, second] = job.papers
  if (!first || !second) throw new Error('the demo job needs two papers')
  const posted: GrantResult[] = []
  const backend: Partial<Backend> = {
    grantLedger: async () => ({
      ...ledger,
      plan: [
        { provider: job.settings.provider, model: job.settings.model, calls: 21, unitPrice: 1000n },
      ],
      payments: [{ transactionId: PAY_TX, amount: 1000n }],
      spent: 1000n,
      accepted: 21_000n,
      budget: 21_000n,
    }),
    postResult: async (input) => {
      const message: GrantResult = { v: 1, type: 'grant.result', ...input }
      posted.push(message)
      return { message, txId: '0.0.5005-1796375001-000000002', sequenceNumber: 9, hashscanUrl: '' }
    },
  }
  const { runtime } = testRuntime(labTools, backend, {
    config: { jobDir: demo, resultBaseUrl: BASE, ...options.config },
  })
  const record: CallRecord = {
    transactionId: PAY_TX,
    outcome: 'answered',
    endpoint: 'http://127.0.0.1:8083/v1/chat/completions',
    request: {
      model: job.settings.model,
      template: 'chatml',
      messages: [{ role: 'user', content: extractionPrompt(job, first) }],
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
    paidAt: '2026-12-05T12:00:00.000Z',
    receipt: { status: 'matched', checkedAt: 'x', sequenceNumber: 3, mismatches: [] },
  }
  await saveCallRecord(runtime.config.recordsDir, record)
  await mkdir(runtime.config.dataDir, { recursive: true })
  const refused = {
    time: 'x',
    role: 'lab',
    tool: 'paid_call',
    stage: 'after',
    inputs: {
      grant_id: GRANT_ID,
      prompt: { chars: 1, sha256: promptHash(extractionPrompt(job, second)) },
    },
    ok: false,
    reason: 'session_call_ceiling',
    transactions: [],
  }
  await appendFile(runtime.config.decisionLog, `${JSON.stringify(refused)}\n`)
  return { runtime, posted, job }
}

const fourLines = 'QUESTION: q?\nMETHOD: m.\nFINDING: f.\nEVIDENCE: l.'

describe('job_items', () => {
  it('returns the specification, the plan and one assembled prompt per paper', async () => {
    const { runtime, job } = await fixture(fourLines)
    const result = await callTool('job_items', {}, runtime)
    if (!result.ok) throw new Error(result.detail)
    const data = result.data as {
      items: { prompt: string }[]
      plan: { calls: number }[]
      specification: string
    }
    expect(data.items).toHaveLength(20)
    expect(data.plan[0]?.calls).toBe(21)
    expect(data.specification).toContain(job.datasetHash)
    expect(data.items[0]?.prompt).toContain(job.papers[0]?.abstract)
  })

  it('refuses with config_invalid when no job is configured', async () => {
    const { runtime } = await fixture(fourLines, { config: { jobDir: null } })
    const result = await callTool('job_items', {}, runtime)
    expect(result).toMatchObject({ ok: false, reason: 'config_invalid' })
  })
})

describe('synthesis_prompt', () => {
  it('builds the prompt from the extractions that parse, and lists the rest as excluded', async () => {
    const { runtime, job } = await fixture(fourLines)
    const result = await callTool('synthesis_prompt', { grant_id: GRANT_ID }, runtime)
    if (!result.ok) throw new Error(result.detail)
    const data = result.data as {
      prompt: string
      included: string[]
      excluded: { why: string }[]
      maxUsdc: string
    }
    expect(data.included).toEqual([job.papers[0]?.id])
    expect(data.prompt).toContain(`[${job.papers[0]?.id}]\nQUESTION: q?`)
    expect(data.excluded[0]).toEqual({ paperId: job.papers[1]?.id, why: 'session_call_ceiling' })
    expect(data.maxUsdc).toBe('0.001')
  })

  it('refuses when no extraction parses', async () => {
    const { runtime } = await fixture('A loose answer.')
    const result = await callTool('synthesis_prompt', { grant_id: GRANT_ID }, runtime)
    expect(result).toMatchObject({ ok: false, reason: 'request_invalid' })
  })
})

describe('build_report and post_result', () => {
  it('writes the report, returns its hash, and posts that hash at the configured address', async () => {
    const { runtime, posted } = await fixture(fourLines)
    const built = await callTool('build_report', { grant_id: GRANT_ID }, runtime)
    if (!built.ok) throw new Error(built.detail)
    const data = built.data as Record<string, unknown>
    const bytes = await readFile(String(data.path))
    expect(data.sha256).toBe(createHash('sha256').update(bytes).digest('hex'))
    expect(data).toMatchObject({
      address: `${BASE}/${GRANT_ID}.html`,
      extracted: 1,
      withoutAnswer: 19,
      paidCalls: 1,
      plannedCalls: 21,
      unspentUsdc: '0.02',
    })
    expect(bytes.toString('utf8')).toContain(
      'No answer: the paid call was refused (session_call_ceiling).',
    )
    const result = await callTool('post_result', { grant_id: GRANT_ID, from_report: true }, runtime)
    expect(result.ok).toBe(true)
    expect(posted).toEqual([
      {
        v: 1,
        type: 'grant.result',
        grantId: GRANT_ID,
        resultUri: `${BASE}/${GRANT_ID}.html`,
        resultHash: data.sha256,
      },
    ])
  })

  it('builds the same bytes twice from the same inputs', async () => {
    const { runtime } = await fixture(fourLines)
    const first = await callTool('build_report', { grant_id: GRANT_ID }, runtime)
    const second = await callTool('build_report', { grant_id: GRANT_ID }, runtime)
    if (!first.ok || !second.ok) throw new Error('build_report failed')
    expect(second.data.sha256).toBe(first.data.sha256)
  })

  it('refuses to post a report that was not built, or without a base URL, or with a text too', async () => {
    const { runtime } = await fixture(fourLines)
    const unbuilt = await callTool(
      'post_result',
      { grant_id: GRANT_ID, from_report: true },
      runtime,
    )
    expect(unbuilt).toMatchObject({ ok: false, reason: 'input_invalid' })
    const both = await callTool(
      'post_result',
      { grant_id: GRANT_ID, from_report: true, result: 'text' },
      runtime,
    )
    expect(both).toMatchObject({ ok: false, reason: 'input_invalid' })
    const { runtime: noBase } = await fixture(fourLines, { config: { resultBaseUrl: null } })
    await callTool('build_report', { grant_id: GRANT_ID }, noBase)
    const unhosted = await callTool(
      'post_result',
      { grant_id: GRANT_ID, from_report: true },
      noBase,
    )
    expect(unhosted).toMatchObject({ ok: false, reason: 'config_invalid' })
  })
})
