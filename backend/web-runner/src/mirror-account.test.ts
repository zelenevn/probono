import { describe, expect, it } from 'vitest'
import { HttpError } from './errors.ts'
import { mirrorAccountKeyReader } from './mirror-account.ts'

const base = 'https://mirror.example'

function reader(respond: (url: string) => Response | Promise<Response>) {
  const seen: string[] = []
  const read = mirrorAccountKeyReader({
    mirrorNodeUrl: base,
    fetch: async (input) => {
      seen.push(String(input))
      return respond(String(input))
    },
  })
  return { read, seen }
}

describe('mirrorAccountKeyReader', () => {
  it('returns the key the Mirror Node shows', async () => {
    const key = { _type: 'ED25519', key: 'ab'.repeat(32) }
    const { read, seen } = reader(() => Response.json({ account: '0.0.5', key }))
    expect(await read('0.0.5')).toEqual(key)
    expect(seen).toEqual([`${base}/api/v1/accounts/0.0.5`])
  })

  it('returns null for an account it does not know', async () => {
    const { read } = reader(() => Response.json({ _status: { messages: [] } }, { status: 404 }))
    expect(await read('0.0.5')).toBeNull()
  })

  it('reports another answer or a failed read as a 502', async () => {
    for (const respond of [
      () => new Response('oops', { status: 500 }),
      () => Response.json({ account: '0.0.5' }),
      () => Promise.reject(new Error('offline')),
    ]) {
      const { read } = reader(respond)
      const error = await read('0.0.5').catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(HttpError)
      expect((error as HttpError).status).toBe(502)
      expect((error as HttpError).code).toBe('mirror_unavailable')
    }
  })
})
