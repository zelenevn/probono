import { describe, expect, it } from 'vitest'
import { signerGrants } from './signer-grants.ts'
import { UpstreamError } from './upstream.ts'

function answering(status: number, body: unknown) {
  const seen: string[] = []
  const fetchStub = (async (url: string | URL) => {
    seen.push(String(url))
    return new Response(JSON.stringify(body), { status })
  }) as typeof fetch
  return { fetchStub, seen }
}

describe('signerGrants', () => {
  it('reads the lab account of a grant from the signer', async () => {
    const { fetchStub, seen } = answering(200, { grantId: 'grant-1234', labAccountId: '0.0.1001' })
    const read = signerGrants({ signerUrl: 'http://signer:8081/', fetch: fetchStub })
    await expect(read('grant-1234')).resolves.toEqual({ labAccountId: '0.0.1001' })
    expect(seen).toEqual(['http://signer:8081/grants/grant-1234'])
  })

  it('answers null for an unknown grant', async () => {
    const { fetchStub } = answering(404, { error: 'unknown_grant' })
    await expect(
      signerGrants({ signerUrl: 'http://s', fetch: fetchStub })('grant-1234'),
    ).resolves.toBeNull()
  })

  it('throws an upstream error when the signer fails or answers badly', async () => {
    const failing = signerGrants({ signerUrl: 'http://s', fetch: answering(500, {}).fetchStub })
    await expect(failing('grant-1234')).rejects.toBeInstanceOf(UpstreamError)
    const odd = signerGrants({
      signerUrl: 'http://s',
      fetch: answering(200, { labAccountId: 7 }).fetchStub,
    })
    await expect(odd('grant-1234')).rejects.toBeInstanceOf(UpstreamError)
    const offline = signerGrants({
      signerUrl: 'http://s',
      fetch: (async () => {
        throw new Error('offline')
      }) as typeof fetch,
    })
    await expect(offline('grant-1234')).rejects.toMatchObject({ code: 'signer_unavailable' })
  })
})
