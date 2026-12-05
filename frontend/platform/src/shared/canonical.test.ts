import { describe, expect, it } from 'vitest'
import { grantRequest } from '../features/grants/messages'
import feedMessage from './__fixtures__/grant-request-message.json'
import { canonicalBytes, canonicalJson, sha256Hex } from './canonical'

const fromBase64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0))

describe('canonicalJson (RFC 8785)', () => {
  it('matches the RFC 8785 sample (section 3.2.2): numbers, literals and escaping', () => {
    const input =
      '{"numbers":[333333333.33333329,1E30,4.50,2e-3,0.000000000000000000000000001],' +
      '"string":"\\u20ac$\\u000F\\u000aA\'\\u0042\\u0022\\u005c\\\\\\"\\/","literals":[null,true,false]}'
    expect(canonicalJson(JSON.parse(input))).toBe(
      '{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],' +
        '"string":"€$\\u000f\\nA\'B\\"\\\\\\\\\\"/"}',
    )
  })

  it('sorts keys by UTF-16 code units (RFC 8785 section 3.2.3)', () => {
    const input =
      '{"\\u20ac":"Euro Sign","\\r":"Carriage Return","\\ufb33":"Hebrew Letter Dalet With Dagesh",' +
      '"1":"One","\\ud83d\\ude00":"Emoji: Grinning Face","\\u0080":"Control",' +
      '"\\u00f6":"Latin Small Letter O With Diaeresis"}'
    const keys = Object.keys(JSON.parse(canonicalJson(JSON.parse(input))) as object)
    // JSON.parse re-orders integer-like keys first, so compare the text order instead.
    const text = canonicalJson(JSON.parse(input))
    const order = ['\\r', '1', '\u0080', 'ö', '€', '😀', 'דּ'].map((k) => text.indexOf(`"${k}"`))
    expect(order.every((at, i) => at >= 0 && (i === 0 || at > (order[i - 1] ?? -1)))).toBe(true)
    expect(keys).toHaveLength(7)
  })

  it('serializes numbers the ECMAScript way (RFC 8785 appendix B samples)', () => {
    expect(canonicalJson([0, -0, 1e21, 1e-7, 123456789012345680000, 9007199254740991])).toBe(
      '[0,0,1e+21,1e-7,123456789012345680000,9007199254740991]',
    )
  })

  it('throws on values with no JSON form', () => {
    expect(() => canonicalJson(undefined)).toThrow()
  })

  it('reproduces, byte for byte, a grant.request the request feed accepted', async () => {
    const bytes = fromBase64(feedMessage.message)
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes))
    expect(grantRequest.safeParse(parsed).success).toBe(true)
    expect(canonicalBytes(parsed)).toEqual(bytes)
    expect(await sha256Hex(canonicalBytes(parsed))).toBe(await sha256Hex(bytes))
  })
})
