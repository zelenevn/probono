import { proto } from '@hiero-ledger/proto'
import { describe, expect, it } from 'vitest'
import { checkOwnerKey, encodeOneOfTwo } from './key'

const OWNER = 'aa'.repeat(32)
const AGENT = 'bb'.repeat(32)
const bytes = (hex: string) => Uint8Array.from(Buffer.from(hex, 'hex'))
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')

/** The key the Hedera SDK encodes, as the Mirror Node shows it. */
const sdkKey = (k: proto.IKey) => ({
  _type: 'ProtobufEncoded',
  key: hex(proto.Key.encode(k).finish()),
})
const oneOf = (threshold: number, ...keys: string[]) =>
  sdkKey({
    thresholdKey: { threshold, keys: { keys: keys.map((k) => ({ ed25519: bytes(k) })) } },
  })

describe('checkOwnerKey', () => {
  it('accepts a 1-of-2 key over the owner and the agent, in either order', () => {
    expect(checkOwnerKey(oneOf(1, AGENT, OWNER), OWNER)).toMatchObject({
      ok: true,
      owner: { hex: OWNER },
      other: { hex: AGENT },
    })
    expect(checkOwnerKey(oneOf(1, OWNER, AGENT), OWNER.toUpperCase()).ok).toBe(true)
  })

  it('accepts an ECDSA member', () => {
    const ecdsa = `02${'cc'.repeat(32)}`
    const key = sdkKey({
      thresholdKey: {
        threshold: 1,
        keys: { keys: [{ ed25519: bytes(OWNER) }, { ECDSASecp256k1: bytes(ecdsa) }] },
      },
    })
    expect(checkOwnerKey(key, OWNER)).toMatchObject({ ok: true, other: { hex: ecdsa } })
  })

  it('refuses a key without the owner, a 2-of-2 key and a plain key list', () => {
    expect(checkOwnerKey(oneOf(1, AGENT, 'cc'.repeat(32)), OWNER)).toMatchObject({
      ok: false,
      detail: expect.stringMatching(/not one of the two/),
    })
    expect(checkOwnerKey(oneOf(2, AGENT, OWNER), OWNER)).toMatchObject({
      ok: false,
      detail: expect.stringMatching(/2 of 2/),
    })
    const list = sdkKey({
      keyList: { keys: [{ ed25519: bytes(OWNER) }, { ed25519: bytes(AGENT) }] },
    })
    expect(checkOwnerKey(list, OWNER).ok).toBe(false)
  })

  it("says when the key is already the owner's alone", () => {
    expect(checkOwnerKey({ _type: 'ED25519', key: OWNER }, OWNER)).toMatchObject({
      ok: false,
      detail: expect.stringMatching(/already been taken off/),
    })
  })

  it('refuses malformed bytes without throwing', () => {
    expect(checkOwnerKey({ _type: 'ProtobufEncoded', key: '2a05' }, OWNER).ok).toBe(false)
    expect(checkOwnerKey({ _type: 'ProtobufEncoded', key: 'zz' }, OWNER).ok).toBe(false)
    expect(checkOwnerKey(null, OWNER).ok).toBe(false)
  })

  it('encodes the sample key exactly as the SDK does', () => {
    expect(encodeOneOfTwo(AGENT, OWNER)).toBe(oneOf(1, AGENT, OWNER).key)
  })
})
