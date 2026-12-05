import { describe, expect, it } from 'vitest'
import { checkTimes, parseSignedText, readTime } from './signed-text.ts'

const text = [
  'platform.example wants you to sign a Probono upload with your Hedera account:',
  '0.0.1001',
  '',
  'Probono upload',
  '',
  'Kind: spec',
  'Grant: grant-0011',
  'Version: 1',
  'Nonce: abc',
  'Issued At: 2026-12-05T10:00:00.000Z',
  'Expiration Time: 2026-12-05T10:10:00.000Z',
].join('\n')

describe('parseSignedText', () => {
  it('reads the domain, account, title and lines', () => {
    expect(parseSignedText(text)).toEqual({
      domain: 'platform.example',
      account: '0.0.1001',
      title: 'Probono upload',
      fields: {
        Kind: 'spec',
        Grant: 'grant-0011',
        Version: '1',
        Nonce: 'abc',
        'Issued At': '2026-12-05T10:00:00.000Z',
        'Expiration Time': '2026-12-05T10:10:00.000Z',
      },
    })
  })

  it('refuses texts that do not follow the format', () => {
    expect(parseSignedText(text.replace('wants you to sign', 'asks'))).toBeNull()
    expect(
      parseSignedText(text.replace('\n\nProbono upload\n\n', '\nProbono upload\n\n')),
    ).toBeNull()
    expect(parseSignedText(`${text}\nKind: report`)).toBeNull()
    expect(parseSignedText(`${text}\nnot a line`)).toBeNull()
    expect(parseSignedText(text.replace('spec', 'spéc'))).toBeNull()
    expect(parseSignedText(text.replace(/\n/g, '\r\n'))).toBeNull()
  })
})

describe('checkTimes', () => {
  const issued = Date.parse('2026-12-05T10:00:00.000Z')
  const expires = Date.parse('2026-12-05T10:10:00.000Z')

  it('accepts a text inside its times', () => {
    expect(checkTimes(issued, expires, issued + 1_000)).toBeNull()
  })

  it('refuses an expired text, one issued in the future, and one with times too far apart', () => {
    expect(checkTimes(issued, expires, expires + 1)).toMatch(/expired/)
    expect(checkTimes(issued, expires, issued - 120_000)).toMatch(/future/)
    expect(checkTimes(issued, expires + 1, issued)).toMatch(/10 minutes/)
    expect(checkTimes(expires, issued, issued)).toMatch(/not after/)
  })

  it('reads ISO times and whole Unix seconds', () => {
    expect(readTime('2026-12-05T10:00:00.000Z')).toBe(issued)
    expect(readTime('2026-12-05T10:00:00Z')).toBe(issued)
    expect(readTime(issued / 1000)).toBe(issued)
    expect(readTime('yesterday')).toBeNull()
    expect(readTime(1.5)).toBeNull()
  })
})
