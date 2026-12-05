import { describe, expect, it } from 'vitest'
import { buildSignedMessage, parseSignedMessage } from './message'

const spec = {
  domain: 'probono-platform.dadlidursl.workers.dev',
  purpose: 'sign in to Probono',
  accountId: '0.0.4823001',
  title: 'Probono sign-in',
  lines: [['Network', 'hedera:testnet']] as const,
  nonce: '00112233445566778899aabbccddeeff',
  now: new Date('2026-12-05T10:00:00.000Z'),
}

describe('buildSignedMessage', () => {
  it('writes the shared layout with a 10-minute expiry', () => {
    expect(buildSignedMessage(spec)).toBe(
      [
        'probono-platform.dadlidursl.workers.dev wants you to sign in to Probono with your Hedera account:',
        '0.0.4823001',
        '',
        'Probono sign-in',
        '',
        'Network: hedera:testnet',
        'Version: 1',
        'Nonce: 00112233445566778899aabbccddeeff',
        'Issued At: 2026-12-05T10:00:00.000Z',
        'Expiration Time: 2026-12-05T10:10:00.000Z',
      ].join('\n'),
    )
  })

  it('round-trips the title and lines', () => {
    const parsed = parseSignedMessage(buildSignedMessage(spec))
    expect(parsed?.title).toBe('Probono sign-in')
    expect(parsed?.account).toBe('0.0.4823001')
    expect(parsed?.fields).toMatchObject({ Network: 'hedera:testnet', Version: '1' })
    expect(parseSignedMessage('hello')).toBeNull()
  })

  it('refuses non-ASCII, empty or multi-line values', () => {
    expect(() => buildSignedMessage({ ...spec, lines: [['Title', 'Résumé']] })).toThrow()
    expect(() => buildSignedMessage({ ...spec, lines: [['Title', 'a\nb']] })).toThrow()
    expect(() => buildSignedMessage({ ...spec, lines: [['Title', '']] })).toThrow()
  })
})
