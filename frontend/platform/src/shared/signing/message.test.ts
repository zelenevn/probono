import { describe, expect, it } from 'vitest'
import { buildSignedMessage, parseSignedMessage, signInMessage, uploadMessage } from './message'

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

const common = {
  domain: 'localhost:5174',
  accountId: '0.0.4823001',
  nonce: '0123456789abcdef0123456789abcdef',
  now: new Date('2026-12-05T18:00:00.000Z'),
}

describe('contract templates (byte for byte)', () => {
  it('sign-in', () => {
    const expected =
      'localhost:5174 wants you to sign in to Probono with your Hedera account:\n' +
      '0.0.4823001\n' +
      '\n' +
      'Probono sign-in\n' +
      '\n' +
      'Network: hedera:testnet\n' +
      'Version: 1\n' +
      'Nonce: 0123456789abcdef0123456789abcdef\n' +
      'Issued At: 2026-12-05T18:00:00.000Z\n' +
      'Expiration Time: 2026-12-05T18:10:00.000Z'
    expect(new TextEncoder().encode(signInMessage(common))).toEqual(
      new TextEncoder().encode(expected),
    )
  })

  it('upload', () => {
    const sha = 'a'.repeat(64)
    const expected =
      'localhost:5174 wants you to sign a Probono upload with your Hedera account:\n' +
      '0.0.4823001\n' +
      '\n' +
      'Probono upload\n' +
      '\n' +
      'Kind: report\n' +
      'Grant: grant-bf5599b2d4d33f01\n' +
      `SHA-256: ${sha}\n` +
      'Network: hedera:testnet\n' +
      'Version: 1\n' +
      'Nonce: 0123456789abcdef0123456789abcdef\n' +
      'Issued At: 2026-12-05T18:00:00.000Z\n' +
      'Expiration Time: 2026-12-05T18:10:00.000Z'
    const text = uploadMessage({
      ...common,
      kind: 'report',
      grantId: 'grant-bf5599b2d4d33f01',
      sha256: sha,
    })
    expect(new TextEncoder().encode(text)).toEqual(new TextEncoder().encode(expected))
    expect(() =>
      uploadMessage({ ...common, kind: 'spec', grantId: 'g-1', sha256: 'ABC' }),
    ).toThrow()
  })
})
