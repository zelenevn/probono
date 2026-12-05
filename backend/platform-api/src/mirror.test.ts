import { describe, expect, it } from 'vitest'
import { ed25519Key, mirrorKeyOf, mirrorListKey } from '../test/support/keys.ts'
import { mirrorAccounts } from './mirror.ts'
import { UpstreamError } from './upstream.ts'

function answering(status: number, body: unknown): typeof fetch {
  return (async () => new Response(JSON.stringify(body), { status })) as typeof fetch
}

const read = (status: number, body: unknown) =>
  mirrorAccounts({ fetch: answering(status, body) })('0.0.1001')

describe('mirrorAccounts', () => {
  it('reads a simple key and a key list', async () => {
    const key = mirrorKeyOf(ed25519Key().publicKey)
    await expect(read(200, { account: '0.0.1001', key })).resolves.toEqual({ key })
    const list = mirrorListKey([ed25519Key().publicKey], 1)
    await expect(read(200, { account: '0.0.1001', key: list })).resolves.toEqual({ key: list })
  })

  it('answers null for an unknown or deleted account', async () => {
    await expect(read(404, { _status: { messages: [] } })).resolves.toBeNull()
    await expect(read(200, { deleted: true, key: null })).resolves.toBeNull()
  })

  it('throws an upstream error for a missing or malformed key', async () => {
    await expect(read(200, { account: '0.0.1001' })).rejects.toBeInstanceOf(UpstreamError)
    await expect(read(200, { key: { _type: 'RSA_3072', key: 'abcd' } })).rejects.toMatchObject({
      code: 'mirror_unavailable',
    })
    await expect(read(200, { key: { _type: 'ED25519', key: 'zz' } })).rejects.toBeInstanceOf(
      UpstreamError,
    )
    await expect(
      read(200, { key: { _type: 'ProtobufEncoded', key: 'ffffffff' } }),
    ).rejects.toBeInstanceOf(UpstreamError)
  })

  it('throws an upstream error when the Mirror Node fails', async () => {
    await expect(read(500, {})).rejects.toMatchObject({ code: 'mirror_unavailable' })
  })
})
