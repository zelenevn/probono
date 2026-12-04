import { afterEach, describe, expect, it, vi } from 'vitest'
import { MIRROR_NODE_TIMEOUT_MS, MirrorNodeError, readTopic } from './mirror.ts'

const TOPIC = '0.0.4242'
const emptyPage = JSON.stringify({ messages: [], links: { next: null } })

function hangingFetch() {
  const signals: (AbortSignal | undefined)[] = []
  const fetchImpl = (_input: string | URL | Request, init?: RequestInit) => {
    signals.push(init?.signal ?? undefined)
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
    })
  }
  return { fetchImpl: fetchImpl as typeof fetch, signals }
}

const read = (fetchImpl: typeof fetch, extra: Record<string, unknown> = {}) =>
  readTopic({ topicId: TOPIC, mirrorNodeUrl: 'https://mirror.test', fetch: fetchImpl, ...extra })

afterEach(() => {
  vi.restoreAllMocks()
})

describe('readTopic timeout', () => {
  it('defaults to 10 seconds per Mirror Node request', async () => {
    expect(MIRROR_NODE_TIMEOUT_MS).toBe(10_000)
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    const signals: (AbortSignal | null | undefined)[] = []
    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
      signals.push(init?.signal)
      return new Response(emptyPage)
    }) as typeof fetch
    await read(fetchImpl)
    expect(timeout).toHaveBeenCalledWith(10_000)
    expect(signals[0]).toBeInstanceOf(AbortSignal)
  })

  it('gives up on a request that takes longer than timeoutMs', async () => {
    const { fetchImpl } = hangingFetch()
    const error = await read(fetchImpl, { timeoutMs: 20 }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(MirrorNodeError)
    expect(String(error)).toMatch(/timed out after 20 ms/)
  })

  it('still stops when the caller aborts', async () => {
    const { fetchImpl } = hangingFetch()
    const controller = new AbortController()
    const pending = read(fetchImpl, { signal: controller.signal, timeoutMs: 60_000 })
    controller.abort()
    await expect(pending).rejects.toBeInstanceOf(MirrorNodeError)
  })

  it.each([0, -1, 1.5, Number.NaN])('refuses timeoutMs %s', async (timeoutMs) => {
    await expect(read(hangingFetch().fetchImpl, { timeoutMs })).rejects.toThrow(RangeError)
  })
})
