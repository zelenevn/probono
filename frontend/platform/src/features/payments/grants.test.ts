import { describe, expect, it } from 'vitest'
import { grantIndex, grantOf, matchesGrant } from './grants'

const LIVE = { id: 'grant-0d00bb7099fc8528', title: 'PKD1 summaries', grantAccount: '0.0.11752296' }
const SAMPLE = { id: '0142', title: 'Sample grant', grantAccount: '0.0.4851290', sample: true }
const index = grantIndex([SAMPLE, LIVE])

describe('grantOf', () => {
  it("uses the indexer's grantId and the list's title", () => {
    expect(grantOf({ payer: LIVE.grantAccount, grantId: LIVE.id }, index)).toEqual({
      key: LIVE.id,
      id: LIVE.id,
      title: LIVE.title,
      account: LIVE.grantAccount,
    })
  })

  it('maps the payer to its grant when the indexer names none (Mirror Node fallback)', () => {
    expect(grantOf({ payer: LIVE.grantAccount }, index)).toMatchObject({
      key: LIVE.id,
      title: LIVE.title,
    })
  })

  it('keeps an id the list does not have, without a title', () => {
    expect(grantOf({ payer: '0.0.9', grantId: 'grant-new' }, index)).toEqual({
      key: 'grant-new',
      id: 'grant-new',
      title: null,
      account: '0.0.9',
    })
  })

  it('falls back to the payer account, and to null with no payer', () => {
    expect(grantOf({ payer: '0.0.9' }, index)).toEqual({
      key: '0.0.9',
      id: null,
      title: null,
      account: '0.0.9',
    })
    expect(grantOf({ payer: null }, index)).toBeNull()
  })

  it('prefers a live grant over a sample on the same account', () => {
    const both = grantIndex([{ ...SAMPLE, grantAccount: LIVE.grantAccount }, LIVE])
    expect(grantOf({ payer: LIVE.grantAccount }, both)?.id).toBe(LIVE.id)
  })
})

describe('matchesGrant', () => {
  it('matches by grant id or by grant account', () => {
    const g = grantOf({ payer: LIVE.grantAccount }, index)
    expect(matchesGrant(g, LIVE.id)).toBe(true)
    expect(matchesGrant(g, LIVE.grantAccount)).toBe(true)
    expect(matchesGrant(g, '0142')).toBe(false)
    expect(matchesGrant(null, LIVE.id)).toBe(false)
  })
})
