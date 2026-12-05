import { describe, expect, it } from 'vitest'
import { canonicalJson } from '../../shared/canonical'
import { checkStored } from './api'
import {
  budgetOf,
  buildGrantRequest,
  buildGrantResult,
  checkDraft,
  formatUsdc,
  listedModels,
  type PlanLineDraft,
  reasonText,
  remaining,
  toBase64,
} from './plan'

const line = (over: Partial<PlanLineDraft> = {}): PlanLineDraft => ({
  provider: 'open-models.providers.probono.eth',
  model: 'llama-3.3-70b',
  calls: 40,
  unitPrice: '2500',
  ...over,
})

const HASH = 'a'.repeat(64)

const request = (over: Partial<Parameters<typeof buildGrantRequest>[0]> = {}) =>
  buildGrantRequest({
    grantId: 'grant-0007',
    lab: 'halvorsen.labs.probono.eth',
    title: 'Variant effect summaries',
    specUri: 'http://localhost:8087/specs/grant-0007.md',
    specHash: HASH,
    plan: [line(), line({ model: 'deepseek-r1', calls: 10, unitPrice: '12000' })],
    fundBy: 1_765_000_000,
    spendBy: 1_765_600_000,
    account: '0.0.5123456',
    ...over,
  })

describe('budget', () => {
  it('is the sum of calls × unit price, in base units', () => {
    expect(budgetOf([line(), line({ calls: 3, unitPrice: '100' })])).toBe(100_300n)
  })
  it('is unknown while a line has no quote', () => {
    expect(budgetOf([line(), line({ unitPrice: null })])).toBeNull()
  })
  it('formats USDC exactly', () => {
    expect(formatUsdc(2500n)).toBe('0.0025')
    expect(formatUsdc('1000000')).toBe('1.00')
    expect(formatUsdc('1234567890')).toBe('1,234.56789')
  })
  it('never goes below zero when spent', () => {
    expect(remaining('100', '30')).toBe(70n)
    expect(remaining('100', '130')).toBe(0n)
    expect(remaining(null, '1')).toBeNull()
  })
})

describe('form checks', () => {
  const now = 1_765_000_000
  const ok = {
    title: 'A',
    spec: 'text',
    plan: [line()],
    fundBy: now + 3600,
    spendBy: now + 7200,
  }
  it('accepts a complete draft', () => {
    expect(checkDraft(ok, now)).toEqual({})
  })
  it('limits the title to 80 characters and the plan to 4 lines', () => {
    const errors = checkDraft({ ...ok, title: 'x'.repeat(81), plan: Array(5).fill(line()) }, now)
    expect(errors.title).toMatch(/80/)
    expect(errors.plan).toMatch(/4/)
  })
  it('waits for every quote and checks the deadlines', () => {
    const errors = checkDraft(
      { ...ok, plan: [line({ unitPrice: null })], fundBy: now - 1, spendBy: now - 10 },
      now,
    )
    expect(errors.plan).toMatch(/price/)
    expect(errors.fundBy).toMatch(/future/)
    expect(errors.spendBy).toMatch(/before/)
  })
})

describe('grant.request', () => {
  it('validates, computes the budget and encodes canonical JSON', () => {
    const built = request()
    if (!built.ok) throw new Error(built.error)
    expect(built.message.budget).toBe('220000')
    const text = new TextDecoder().decode(built.bytes)
    expect(text).toBe(canonicalJson(built.message))
    // RFC 8785: keys sorted, no whitespace.
    expect(text.startsWith('{"account":"0.0.5123456","budget":"220000","fundBy":')).toBe(true)
  })
  it('refuses a message over 1024 bytes', () => {
    const big = request({
      plan: Array.from({ length: 4 }, (_, i) =>
        line({
          model: `${'m'.repeat(60)}${i}`,
          provider: `${'p'.repeat(50)}.providers.probono.eth`,
        }),
      ),
      title: 'T'.repeat(80),
    })
    expect(big.ok).toBe(false)
    if (!big.ok) expect(big.error).toMatch(/1024/)
  })
  it('refuses a lab that is not an ENS name', () => {
    const bad = request({ lab: 'Halvorsen Lab' })
    expect(bad.ok).toBe(false)
  })
})

describe('grant.result', () => {
  it('carries the report address and hash', () => {
    const built = buildGrantResult({
      grantId: 'grant-0007',
      resultUri: 'http://localhost:8087/reports/grant-0007.html',
      resultHash: HASH,
    })
    expect(built.ok && new TextDecoder().decode(built.bytes)).toBe(
      `{"grantId":"grant-0007","resultHash":"${HASH}","resultUri":"http://localhost:8087/reports/grant-0007.html","type":"grant.result","v":1}`,
    )
  })
})

describe('helpers', () => {
  it('lists models from a comma list, not from a manifest URL', () => {
    expect(listedModels('llama-3.3-70b, deepseek-r1')).toEqual(['llama-3.3-70b', 'deepseek-r1'])
    expect(listedModels('https://x.example/models.json')).toEqual([])
  })
  it('encodes base64 in chunks', () => {
    const bytes = new Uint8Array(70_000).fill(65)
    expect(atob(toBase64(bytes))).toBe('A'.repeat(70_000))
  })
  it('explains refusal codes, and 502 as not the user fault', () => {
    expect(reasonText('over_budget')).toMatch(/budget/)
    expect(reasonText('whatever', 502)).toMatch(/isn't your fault/)
  })
})

describe('checkStored', () => {
  const sha = 'a'.repeat(64)
  it('passes the upload through when the service kept the same bytes', () => {
    const up = { url: 'https://x/specs/g.md', sha256: sha, bytes: 10 }
    expect(checkStored(up, sha, 10)).toBe(up)
  })
  it('refuses a different hash or size', () => {
    expect(() => checkStored({ url: 'u', sha256: 'b'.repeat(64), bytes: 10 }, sha, 10)).toThrow(
      /different bytes/,
    )
    expect(() => checkStored({ url: 'u', sha256: sha, bytes: 11 }, sha, 10)).toThrow()
  })
})
