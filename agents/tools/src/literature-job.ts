import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ToolsError } from './errors.ts'
import { isRecord } from './patterns.ts'

export const JOB_DIR_ENV = 'PROBONO_JOB_DIR'

export const jobFileNames = {
  settings: 'job.json',
  dataset: 'dataset.json',
  extraction: 'extraction-prompt.md',
  synthesis: 'synthesis-prompt.md',
  specification: 'specification.md',
} as const

export const SYNTHESIS_MAX_CHARS = 14_000

export const extractionLabels = ['QUESTION', 'METHOD', 'FINDING', 'EVIDENCE'] as const

export type Paper = {
  id: string
  title: string
  authors: string[]
  published: string
  link: string
  abstract: string
}

export type JobSettings = {
  title: string
  provider: string
  model: string
  seed: number
}

export type LiteratureJob = {
  settings: JobSettings
  topic: string
  source: string
  terms: string
  papers: Paper[]
  datasetHash: string
  extractionTemplate: string
  synthesisTemplate: string
  specification: string
}

export type JobFiles = {
  settings: string
  dataset: Uint8Array
  extraction: string
  synthesis: string
  specification: string
}

export type JobItem = { paperId: string; title: string; prompt: string }

export type Extraction = { question: string; method: string; finding: string; evidence: string }

export type Note = { paperId: string; extraction: Extraction }

const paperIdForm = /^[0-9]{4}\.[0-9]{4,5}v[0-9]+$/
const linkForm = /^https:\/\/arxiv\.org\/abs\/[0-9]{4}\.[0-9]{4,5}v[0-9]+$/
const dateForm = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/

function invalid(detail: string): ToolsError {
  return new ToolsError('config_invalid', `the job: ${detail}`)
}

function text(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw invalid(`${what} is missing`)
  return value
}

function paperFrom(value: unknown, index: number): Paper {
  const what = `paper ${index + 1} of the dataset`
  if (!isRecord(value)) throw invalid(`${what} is not an object`)
  const id = text(value.id, `${what}'s id`)
  if (!paperIdForm.test(id)) throw invalid(`${what} has an id that is not a versioned arXiv ID`)
  const link = text(value.link, `${what}'s link`)
  if (!linkForm.test(link) || !link.endsWith(id))
    throw invalid(`${what} links somewhere other than its arXiv abstract page`)
  const published = text(value.published, `${what}'s date`)
  if (!dateForm.test(published)) throw invalid(`${what} has a date that is not YYYY-MM-DD`)
  const authors = value.authors
  if (!Array.isArray(authors) || authors.length === 0)
    throw invalid(`${what} has no list of authors`)
  return {
    id,
    title: text(value.title, `${what}'s title`),
    authors: authors.map((author, place) => text(author, `${what}'s author ${place + 1}`)),
    published,
    link,
    abstract: text(value.abstract, `${what}'s abstract`),
  }
}

function settingsFrom(source: string): JobSettings {
  let value: unknown
  try {
    value = JSON.parse(source)
  } catch {
    throw invalid(`${jobFileNames.settings} is not JSON`)
  }
  if (!isRecord(value)) throw invalid(`${jobFileNames.settings} is not an object`)
  const seed = value.seed
  if (typeof seed !== 'number' || !Number.isSafeInteger(seed) || seed < 0)
    throw invalid(`${jobFileNames.settings} has no whole-number seed`)
  return {
    title: text(value.title, 'the title'),
    provider: text(value.provider, 'the provider'),
    model: text(value.model, 'the model'),
    seed,
  }
}

function placeholders(template: string, names: readonly string[], file: string): string {
  for (const name of names) {
    if (!template.includes(`{{${name}}}`)) throw invalid(`${file} has no {{${name}}}`)
  }
  return template
}

export function parseJob(files: JobFiles): LiteratureJob {
  let dataset: unknown
  try {
    dataset = JSON.parse(new TextDecoder().decode(files.dataset))
  } catch {
    throw invalid(`${jobFileNames.dataset} is not JSON`)
  }
  if (!isRecord(dataset) || !Array.isArray(dataset.papers) || dataset.papers.length === 0)
    throw invalid(`${jobFileNames.dataset} has no papers`)
  const papers = dataset.papers.map(paperFrom)
  const ids = new Set(papers.map((paper) => paper.id))
  if (ids.size !== papers.length) throw invalid(`${jobFileNames.dataset} lists a paper twice`)
  const datasetHash = createHash('sha256').update(files.dataset).digest('hex')
  if (!files.specification.includes(datasetHash))
    throw invalid(`${jobFileNames.specification} does not name the dataset's hash ${datasetHash}`)
  return {
    settings: settingsFrom(files.settings),
    topic: text(dataset.topic, 'the dataset topic'),
    source: text(dataset.source, 'the dataset source'),
    terms: text(dataset.terms, 'the dataset terms'),
    papers,
    datasetHash,
    extractionTemplate: placeholders(
      files.extraction,
      ['id', 'title', 'abstract'],
      jobFileNames.extraction,
    ),
    synthesisTemplate: placeholders(
      files.synthesis,
      ['count', 'topic', 'notes'],
      jobFileNames.synthesis,
    ),
    specification: files.specification,
  }
}

export async function loadJob(directory: string): Promise<LiteratureJob> {
  const read = async (name: string) => {
    try {
      return await readFile(join(directory, name))
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? 'unreadable'
      throw new ToolsError('config_invalid', `the job file ${join(directory, name)}: ${code}`, {
        cause: error,
      })
    }
  }
  const [settings, dataset, extraction, synthesis, specification] = await Promise.all([
    read(jobFileNames.settings),
    read(jobFileNames.dataset),
    read(jobFileNames.extraction),
    read(jobFileNames.synthesis),
    read(jobFileNames.specification),
  ])
  return parseJob({
    settings: settings.toString('utf8'),
    dataset,
    extraction: extraction.toString('utf8'),
    synthesis: synthesis.toString('utf8'),
    specification: specification.toString('utf8'),
  })
}

function fill(template: string, values: Record<string, string>): string {
  return template.replace(/\{\{([a-z]+)\}\}/g, (whole, name: string) => values[name] ?? whole)
}

export function plannedCalls(job: LiteratureJob): number {
  return job.papers.length + 1
}

export function extractionPrompt(job: LiteratureJob, paper: Paper): string {
  return fill(job.extractionTemplate, {
    id: paper.id,
    title: paper.title,
    abstract: paper.abstract,
  })
}

export function jobItems(job: LiteratureJob): JobItem[] {
  return job.papers.map((paper) => ({
    paperId: paper.id,
    title: paper.title,
    prompt: extractionPrompt(job, paper),
  }))
}

const labelledLine = /^(QUESTION|METHOD|FINDING|EVIDENCE):\s*(\S.*)$/

export function parseExtraction(answer: string): Extraction | null {
  const lines = answer
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
  if (lines.length !== extractionLabels.length) return null
  const values: string[] = []
  for (const [index, line] of lines.entries()) {
    const match = labelledLine.exec(line)
    if (!match || match[1] !== extractionLabels[index] || !match[2]) return null
    values.push(match[2].trim())
  }
  const [question = '', method = '', finding = '', evidence = ''] = values
  return { question, method, finding, evidence }
}

function noteText(note: Note): string {
  const { extraction } = note
  return [
    `[${note.paperId}]`,
    `QUESTION: ${extraction.question}`,
    `METHOD: ${extraction.method}`,
    `FINDING: ${extraction.finding}`,
    `EVIDENCE: ${extraction.evidence}`,
  ].join('\n')
}

export function synthesisPrompt(job: LiteratureJob, notes: readonly Note[]): string {
  return fill(job.synthesisTemplate, {
    count: String(notes.length),
    topic: job.topic,
    notes: notes.map(noteText).join('\n\n'),
  })
}

export function promptHash(prompt: string): string {
  return createHash('sha256').update(prompt).digest('hex')
}
