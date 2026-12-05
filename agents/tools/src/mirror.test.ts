import { describe, expect, it } from 'vitest'
import { json } from '../test/support/world.ts'
import { ToolsError } from './errors.ts'
import {
  MIRROR_RETRY_MS,
  MIRROR_TRIES,
  type MirrorOptions,
  mirrorGet,
  mirrorTopicReader,
  mirrorUrl,
  sharingReads,
} from './mirror.ts'
import { quoteUsdcOut } from './saucerswap.ts'

const TOPIC = '0.0.5005'
const TIMEOUT_MS = 5
const AMOUNTS =
  '0x000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000005f5e100000000000000000000000000000000000000000000000000000000000000b37f'

function hanging(init?: RequestInit): Promise<Response> {
  return new Promise((_, fail) => {
    init?.signal?.addEventListener('abort', () => fail(init.signal?.reason))
  })
}

function mirror(answers: ('hang' | 'refuse' | (() => Response))[]) {
  const urls: string[] = []
  const slept: number[] = []
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    urls.push(String(input))
    const answer = answers[Math.min(urls.length, answers.length) - 1]
    if (answer === 'hang') return hanging(init)
    if (answer === 'refuse') throw new TypeError('fetch failed')
    return answer?.() ?? json({}, 500)
  }) as typeof fetch
  const options: MirrorOptions = {
    fetch: fetchImpl,
    timeoutMs: TIMEOUT_MS,
    mirrorTries: MIRROR_TRIES,
    sleep: async (ms) => {
      slept.push(ms)
    },
  }
  return { urls, slept, options }
}

async function failure(run: Promise<unknown>): Promise<ToolsError> {
  const error = await run.then(
    () => undefined,
    (caught: unknown) => caught,
  )
  if (!(error instanceof ToolsError)) throw new Error(`expected a ToolsError, got ${String(error)}`)
  return error
}

const page = (messages: unknown[]) => () => json({ messages, links: { next: null } })

describe('mirrorGet', () => {
  const path = '/api/v1/accounts/0.0.8008'

  it('reads again after a timeout and returns the answer', async () => {
    const { urls, slept, options } = mirror(['hang', () => json({ account: '0.0.8008' })])
    const answer = await mirrorGet(mirrorUrl(path, options), options)
    expect(answer).toMatchObject({ ok: true, body: { account: '0.0.8008' } })
    expect(urls).toHaveLength(2)
    expect(slept).toEqual([MIRROR_RETRY_MS])
  })

  it('reads again after a refused connection', async () => {
    const { urls, options } = mirror(['refuse', () => json({ account: '0.0.8008' })])
    expect(await mirrorGet(mirrorUrl(path, options), options)).toMatchObject({ ok: true })
    expect(urls).toHaveLength(2)
  })

  it('gives up with mirror_error naming the request after three timeouts', async () => {
    const { urls, options } = mirror(['hang'])
    const url = mirrorUrl(path, options)
    const error = await failure(mirrorGet(url, options))
    expect(error.reason).toBe('mirror_error')
    expect(urls).toHaveLength(MIRROR_TRIES)
    expect(error.detail).toContain(String(url))
    expect(error.detail).toContain(`timed out after ${TIMEOUT_MS} ms, ${MIRROR_TRIES} tries`)
  })

  it('reads once when no retries are asked for', async () => {
    const { urls, options } = mirror(['hang'])
    const error = await failure(mirrorGet(mirrorUrl(path, options), { ...options, mirrorTries: 1 }))
    expect(error.reason).toBe('mirror_error')
    expect(urls).toHaveLength(1)
  })

  it('does not read again when the caller aborts, for a single read or the feed', async () => {
    for (const read of [
      (options: MirrorOptions) => mirrorGet(mirrorUrl(path, options), options),
      (options: MirrorOptions) => mirrorTopicReader(TOPIC, options)(1),
    ]) {
      const { urls, slept, options } = mirror(['hang'])
      const caller = new AbortController()
      const running = read({ ...options, timeoutMs: 60_000, signal: caller.signal })
      caller.abort(new Error('the caller gave up'))
      const error = await running.then(
        () => undefined,
        (caught: unknown) => caught,
      )
      expect(urls).toHaveLength(1)
      expect(slept).toEqual([])
      expect(error).toBeInstanceOf(Error)
    }
  })

  it('does not read again after an answer, even a failed one', async () => {
    const { urls, options } = mirror([() => json({}, 500)])
    expect(await mirrorGet(mirrorUrl(path, options), options)).toMatchObject({ status: 500 })
    expect(urls).toHaveLength(1)
  })
})

describe('the router quote', () => {
  it('asks again after a timeout, and reports three timeouts as mirror_error', async () => {
    const once = mirror(['hang', () => json({ result: AMOUNTS })])
    expect(await quoteUsdcOut(100_000_000n, once.options)).toBe(45_951n)
    expect(once.urls).toHaveLength(2)
    const always = mirror(['hang'])
    const error = await failure(quoteUsdcOut(100_000_000n, always.options))
    expect(error.reason).toBe('mirror_error')
    expect(error.detail).toContain('/api/v1/contracts/call')
    expect(always.urls).toHaveLength(MIRROR_TRIES)
  })
})

describe('mirrorTopicReader', () => {
  it('reads the feed again after a timeout', async () => {
    const { urls, options } = mirror(['hang', page([])])
    const read = await mirrorTopicReader(TOPIC, options)(1)
    expect(read).toEqual({ messages: [], rejected: [], nextSequence: 1 })
    expect(urls).toHaveLength(2)
  })

  it('gives up with mirror_error naming the feed request after three timeouts', async () => {
    const { urls, options } = mirror(['hang'])
    const error = await failure(mirrorTopicReader(TOPIC, options)(1))
    expect(error.reason).toBe('mirror_error')
    expect(urls).toHaveLength(MIRROR_TRIES)
    expect(error.detail).toContain(`/api/v1/topics/${TOPIC}/messages?sequencenumber=gte:1`)
    expect(error.detail).toContain(`${MIRROR_TRIES} tries`)
  })

  it('reports a malformed feed page as mirror_error without reading again', async () => {
    const { urls, options } = mirror([() => json({ nothing: true })])
    const error = await failure(mirrorTopicReader(TOPIC, options)(1))
    expect(error.reason).toBe('mirror_error')
    expect(error.detail).toContain(`topic ${TOPIC} from sequence 1`)
    expect(urls).toHaveLength(1)
  })
})

describe('sharingReads', () => {
  it('makes one request for reads of the same feed at the same time, and a new one after', async () => {
    const { urls, options } = mirror([page([])])
    const read = sharingReads(mirrorTopicReader(TOPIC, options))
    await Promise.all([read(1), read(1)])
    expect(urls).toHaveLength(1)
    await read(1)
    expect(urls).toHaveLength(2)
  })
})
