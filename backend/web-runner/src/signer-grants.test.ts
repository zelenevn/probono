import { describe, expect, it } from 'vitest'
import type { HttpError } from './errors.ts'
import { signerGrantReader } from './signer-grants.ts'

describe('signerGrantReader', () => {
  it('reads every page of the signer’s grants and a grant’s lab account', async () => {
    const seen: string[] = []
    const reader = signerGrantReader({
      url: 'http://signer.test',
      fetch: async (input) => {
        const url = new URL(String(input))
        seen.push(`${url.pathname}${url.search}`)
        if (url.pathname === '/grants/grant-0000000000000002') {
          return Response.json({ grantId: 'grant-0000000000000002', labAccountId: '0.0.5005' })
        }
        if (url.pathname === '/grants/grant-ffffffffffffffff') {
          return Response.json({ error: 'unknown_grant' }, { status: 404 })
        }
        if (url.searchParams.get('after') === 'grant-0000000000000001') {
          return Response.json({
            grants: [{ grantId: 'grant-0000000000000002', account: '0.0.9002' }],
            next: null,
          })
        }
        return Response.json({
          grants: [{ grantId: 'grant-0000000000000001', account: '0.0.9001' }],
          next: 'grant-0000000000000001',
        })
      },
    })
    expect(await reader.list()).toEqual([
      { grantId: 'grant-0000000000000001', account: '0.0.9001' },
      { grantId: 'grant-0000000000000002', account: '0.0.9002' },
    ])
    expect(await reader.labAccountOf('grant-0000000000000002')).toBe('0.0.5005')
    expect(await reader.labAccountOf('grant-ffffffffffffffff')).toBeNull()
    expect(seen.slice(0, 2)).toEqual([
      '/grants?limit=50',
      '/grants?limit=50&after=grant-0000000000000001',
    ])
  })

  it('reports a failed read as a 502', async () => {
    const reader = signerGrantReader({
      url: 'http://signer.test',
      fetch: async () => new Response('no', { status: 500 }),
    })
    const error = await reader.list().catch((caught: unknown) => caught)
    expect((error as HttpError).status).toBe(502)
  })
})
