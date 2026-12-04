import { describe, expect, it } from 'vitest'
import { loadFixtures } from '../test/support/fixtures.ts'
import { canonicalize } from './canonical.ts'
import { messageTypes } from './generated.ts'
import { reasonCodes } from './reasons.ts'
import { checkBudget, decodeMessage, encodeMessage, validateMessage } from './validate.ts'

const fixtures = loadFixtures()
const encoder = new TextEncoder()

describe('fixtures', () => {
  it('cover every message type with one valid and two invalid files', () => {
    for (const type of messageTypes) {
      const own = fixtures.filter((fixture) => fixture.type === type)
      expect(own.filter((fixture) => fixture.expected === 'ok').length).toBeGreaterThanOrEqual(1)
      expect(own.filter((fixture) => fixture.expected !== 'ok').length).toBeGreaterThanOrEqual(2)
    }
  })

  it('live only in folders named after a known message type', () => {
    for (const fixture of fixtures) expect(messageTypes).toContain(fixture.type)
  })

  it('use invalid folders named after a known reason code', () => {
    for (const fixture of fixtures) {
      if (fixture.expected !== 'ok') expect(reasonCodes).toContain(fixture.expected)
    }
  })

  it.each(fixtures.map((fixture) => [fixture.path, fixture] as const))('%s', (_path, fixture) => {
    const result = validateMessage(fixture.value)
    if (fixture.expected === 'ok') {
      expect(result).toMatchObject({ ok: true })
      if (result.ok) expect(result.message.type).toBe(fixture.type)
    } else {
      expect(result).toMatchObject({ ok: false, reason: fixture.expected })
      if (!result.ok) expect(result.detail.length).toBeGreaterThan(0)
    }
  })
})

describe('validateMessage', () => {
  it.each([
    ['a string', 'grant.request'],
    ['an array', []],
    ['null', null],
    ['a number', 1],
  ])('rejects %s as not_an_object', (_label, value) => {
    expect(validateMessage(value)).toMatchObject({ ok: false, reason: 'not_an_object' })
  })

  it('reports unsupported_version for a missing v', () => {
    expect(validateMessage({ type: 'grant.result' })).toMatchObject({
      ok: false,
      reason: 'unsupported_version',
    })
  })

  it('reports unknown_type for a missing type', () => {
    expect(validateMessage({ v: 1 })).toMatchObject({ ok: false, reason: 'unknown_type' })
  })

  it('reports unknown_type for an inherited property name', () => {
    expect(validateMessage({ v: 1, type: 'toString' })).toMatchObject({
      ok: false,
      reason: 'unknown_type',
    })
  })
})

describe('checkBudget', () => {
  const line = (calls: number, unitPrice: string) => ({
    provider: 'node-1.probono.eth',
    model: 'm',
    calls,
    unitPrice,
  })

  it('accepts a budget equal to the sum of calls times unit price', () => {
    expect(checkBudget({ budget: '25000', plan: [line(2, '10000'), line(1, '5000')] })).toBe(true)
  })

  it('rejects a budget that differs by one unit', () => {
    expect(checkBudget({ budget: '25001', plan: [line(2, '10000'), line(1, '5000')] })).toBe(false)
  })

  it('stays exact above the 64-bit range', () => {
    const plan = [line(9007199254740991, '9999999999999999999')]
    expect(checkBudget({ budget: '90071992547409909990992800745259010', plan })).toBe(false)
    expect(checkBudget({ budget: '90071992547409909990992800745259009', plan })).toBe(true)
  })
})

describe('decodeMessage', () => {
  const valid = fixtures.find((fixture) => fixture.path === 'grant.result/valid/basic.json')
  const canonical = canonicalize(valid?.value)

  it('accepts canonical bytes', () => {
    expect(decodeMessage(encoder.encode(canonical))).toMatchObject({ ok: true })
  })

  it('rejects pretty-printed bytes as not_canonical', () => {
    const pretty = JSON.stringify(valid?.value, null, 2)
    expect(decodeMessage(encoder.encode(pretty))).toMatchObject({
      ok: false,
      reason: 'not_canonical',
    })
  })

  it('rejects more than 1024 bytes as too_large before parsing', () => {
    expect(decodeMessage(new Uint8Array(1025).fill(0x20))).toMatchObject({
      ok: false,
      reason: 'too_large',
    })
  })

  it('rejects invalid UTF-8 as invalid_json', () => {
    expect(decodeMessage(new Uint8Array([0x7b, 0xff, 0x7d]))).toMatchObject({
      ok: false,
      reason: 'invalid_json',
    })
  })

  it('rejects broken JSON as invalid_json', () => {
    expect(decodeMessage(encoder.encode('{"v":1,'))).toMatchObject({
      ok: false,
      reason: 'invalid_json',
    })
  })
})

describe('encodeMessage', () => {
  it('returns the canonical UTF-8 bytes of a valid message', () => {
    const valid = fixtures.find(
      (fixture) => fixture.path === 'grant.request/valid/unicode-title.json',
    )
    const bytes = encodeMessage(valid?.value as never)
    expect(new TextDecoder().decode(bytes)).toBe(canonicalize(valid?.value))
  })

  it('throws a MessageError carrying the reason code', () => {
    const tooLarge = fixtures.find((fixture) => fixture.expected === 'too_large')
    expect(() => encodeMessage(tooLarge?.value as never)).toThrow(
      expect.objectContaining({ reason: 'too_large' }),
    )
  })
})

describe('deadline order', () => {
  const basic = fixtures.find((fixture) => fixture.path === 'grant.request/valid/basic.json')
    ?.value as Record<string, unknown>

  it('accepts fundBy equal to spendBy', () => {
    expect(validateMessage({ ...basic, fundBy: 1796400000, spendBy: 1796400000 })).toMatchObject({
      ok: true,
    })
  })

  it('rejects spendBy before fundBy as deadline_order', () => {
    const result = validateMessage({ ...basic, fundBy: 1796400001, spendBy: 1796400000 })
    expect(result).toMatchObject({ ok: false, reason: 'deadline_order' })
  })
})
