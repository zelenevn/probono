import { ToolsError } from './errors.ts'
import { fetchWithTimeout, type HttpOptions, RequestFailedError } from './http.ts'
import { isRecord } from './patterns.ts'

export const OLLAMA_URL_ENV = 'PROBONO_OLLAMA_URL'
export const DEFAULT_OLLAMA_URL = 'http://127.0.0.1:11434'
const LIST_TIMEOUT_MS = 10_000
const GENERATE_TIMEOUT_MS = 300_000
const PULL_TIMEOUT_MS = 1_800_000

export type LoadedModel = { model: string; sizeBytes: number; vramBytes: number }

export type Generated = { evalCount: number; evalDurationNs: number }

export type OllamaClient = {
  url: string
  tags(): Promise<string[]>
  ps(): Promise<LoadedModel[]>
  generate(model: string, prompt: string, numPredict: number): Promise<Generated>
  pull(model: string): Promise<void>
}

function failed(detail: string, cause?: unknown): ToolsError {
  return new ToolsError('model_server_error', detail, { cause })
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

export function ollamaClient(url: string, options: HttpOptions = {}): OllamaClient {
  const base = url.replace(/\/+$/, '')
  async function call(path: string, init: RequestInit, timeoutMs: number): Promise<unknown> {
    let response: Response
    try {
      response = await fetchWithTimeout(`${base}${path}`, init, options, timeoutMs)
    } catch (error) {
      if (error instanceof RequestFailedError) throw failed(error.message, error)
      throw error
    }
    let body: unknown
    try {
      body = await response.json()
    } catch (error) {
      throw failed(`${base}${path} answered HTTP ${response.status} without JSON`, error)
    }
    if (!response.ok) {
      const reason = isRecord(body) && typeof body.error === 'string' ? `: ${body.error}` : ''
      throw failed(`${base}${path} answered HTTP ${response.status}${reason}`)
    }
    return body
  }
  const post = (path: string, body: unknown, timeoutMs: number) =>
    call(
      path,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
      timeoutMs,
    )
  const models = (body: unknown): unknown[] =>
    isRecord(body) && Array.isArray(body.models) ? body.models : []
  return {
    url: base,
    async tags() {
      const body = await call('/api/tags', { method: 'GET' }, LIST_TIMEOUT_MS)
      return models(body)
        .map((entry) => (isRecord(entry) && typeof entry.name === 'string' ? entry.name : null))
        .filter((name): name is string => name !== null)
    },
    async ps() {
      const body = await call('/api/ps', { method: 'GET' }, LIST_TIMEOUT_MS)
      return models(body)
        .filter(isRecord)
        .filter((entry) => typeof entry.name === 'string')
        .map((entry) => ({
          model: entry.name as string,
          sizeBytes: count(entry.size),
          vramBytes: count(entry.size_vram),
        }))
    },
    async generate(model, prompt, numPredict) {
      const body = await post(
        '/api/generate',
        {
          model,
          prompt,
          stream: false,
          options: { num_predict: numPredict, temperature: 0, seed: 0 },
        },
        GENERATE_TIMEOUT_MS,
      )
      if (!isRecord(body)) throw failed(`${base}/api/generate answered without an object`)
      return { evalCount: count(body.eval_count), evalDurationNs: count(body.eval_duration) }
    },
    async pull(model) {
      const body = await post('/api/pull', { model, stream: false }, PULL_TIMEOUT_MS)
      if (!isRecord(body) || body.status !== 'success') {
        throw failed(`${base}/api/pull did not report success for ${model}`)
      }
    },
  }
}
