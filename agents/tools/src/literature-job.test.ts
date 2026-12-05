import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ToolsError } from './errors.ts'
import { grantLedgerFrom } from './grant-ledger.ts'
import {
  extractionPrompt,
  jobItems,
  loadJob,
  parseExtraction,
  parseJob,
  plannedCalls,
  SYNTHESIS_MAX_CHARS,
  synthesisPrompt,
} from './literature-job.ts'

const papers = [
  {
    id: '2601.00001v1',
    title: 'A {{abstract}} title',
    authors: ['A. Author'],
    published: '2026-01-02',
    link: 'https://arxiv.org/abs/2601.00001v1',
    abstract: 'Costs $1 and {{id}} stays.',
  },
]

function files(overrides: Record<string, unknown> = {}) {
  const dataset = new TextEncoder().encode(
    JSON.stringify({ topic: 'T', source: 'S', terms: 'CC0', papers, ...overrides }),
  )
  const hash = createHash('sha256').update(dataset).digest('hex')
  return {
    settings: JSON.stringify({
      title: 'Job',
      provider: 'p.providers.probono.eth',
      model: 'm',
      seed: 0,
    }),
    dataset,
    extraction: 'ID {{id}} / {{title}} / {{abstract}}',
    synthesis: '{{count}} on {{topic}}\n{{notes}}',
    specification: `hash ${hash}`,
  }
}

function reason(run: () => unknown): string | undefined {
  try {
    run()
  } catch (error) {
    return error instanceof ToolsError ? error.reason : 'other'
  }
  return undefined
}

describe('parseJob', () => {
  it('fills each placeholder once, without reading placeholders inside the values', () => {
    const job = parseJob(files())
    const [paper] = job.papers
    if (!paper) throw new Error('one paper expected')
    expect(extractionPrompt(job, paper)).toBe(
      'ID 2601.00001v1 / A {{abstract}} title / Costs $1 and {{id}} stays.',
    )
    expect(jobItems(job)).toHaveLength(1)
    expect(plannedCalls(job)).toBe(2)
  })

  it('refuses a specification that does not name the dataset hash', () => {
    expect(reason(() => parseJob({ ...files(), specification: 'no hash here' }))).toBe(
      'config_invalid',
    )
  })

  it('refuses a prompt without its placeholders and a paper without a proper link', () => {
    expect(reason(() => parseJob({ ...files(), extraction: 'no placeholders' }))).toBe(
      'config_invalid',
    )
    const badLink = [{ ...papers[0], link: 'https://example.org/2601.00001v1' }]
    expect(reason(() => parseJob(files({ papers: badLink })))).toBe('config_invalid')
  })
})

describe('parseExtraction', () => {
  it('reads four labelled lines in order, ignoring blank lines and surrounding spaces', () => {
    expect(parseExtraction('QUESTION: q\n\n  METHOD: m \nFINDING: f\nEVIDENCE: l\n')).toEqual({
      question: 'q',
      method: 'm',
      finding: 'f',
      evidence: 'l',
    })
  })

  it('leaves anything else unparsed', () => {
    expect(
      parseExtraction('Here are the lines:\nQUESTION: q\nMETHOD: m\nFINDING: f\nEVIDENCE: l'),
    ).toBeNull()
    expect(parseExtraction('METHOD: m\nQUESTION: q\nFINDING: f\nEVIDENCE: l')).toBeNull()
    expect(parseExtraction('**QUESTION:** q\nMETHOD: m\nFINDING: f\nEVIDENCE: l')).toBeNull()
    expect(parseExtraction('QUESTION:\nMETHOD: m\nFINDING: f\nEVIDENCE: l')).toBeNull()
  })
})

describe('the demo job', () => {
  it('loads, names its dataset by hash and keeps a full synthesis prompt inside the limit', async () => {
    const job = await loadJob(join(import.meta.dirname, '..', '..', '..', 'demo'))
    expect(job.papers).toHaveLength(20)
    expect(plannedCalls(job)).toBe(21)
    const long = 'x'.repeat(120)
    const notes = job.papers.map((paper) => ({
      paperId: paper.id,
      extraction: { question: long, method: long, finding: long, evidence: long },
    }))
    expect(synthesisPrompt(job, notes).length).toBeLessThan(SYNTHESIS_MAX_CHARS)
  })
})

describe('grantLedgerFrom', () => {
  it('reads the totals, the plan and the payments of a grant', () => {
    const ledger = grantLedgerFrom(
      {
        grantId: 'grant-1234',
        account: '0.0.9001',
        state: 'active',
        terms: {
          budget: '21000',
          title: 'T',
          plan: [{ provider: 'p', model: 'm', calls: 21, unitPrice: '1000' }],
        },
        accepted: '21000',
        spent: '2000',
        refunded: '0',
        reserved: '1000',
        payments: [{ transactionId: '0.0.7-1796471094-925529605', amount: '1000' }],
      },
      'grant-1234',
    )
    expect(ledger.budget).toBe(21000n)
    expect(ledger.plan[0]?.unitPrice).toBe(1000n)
    expect(ledger.reserved).toBe(1000n)
    expect(ledger.payments).toEqual([
      { transactionId: '0.0.7-1796471094-925529605', amount: 1000n },
    ])
  })

  it('refuses an answer for another grant', () => {
    expect(reason(() => grantLedgerFrom({ grantId: 'grant-9999' }, 'grant-1234'))).toBe(
      'signer_error',
    )
  })
})
