import { describe, expect, it } from 'vitest'
import { signInMessage } from '../test/support/wallet.ts'
import { HttpError } from './errors.ts'
import { buildSignInText, checkSignInMessage, SIGN_IN_TITLE } from './sign-in-message.ts'

const account = '0.0.5005'
const now = Date.parse('2026-12-05T18:01:00.000Z')
const rules = { allowedDomains: ['probono.example'], now }

function refusal(text: string, accountId = account, at = rules): string {
  try {
    checkSignInMessage(text, accountId, at)
  } catch (error) {
    if (error instanceof HttpError) return error.code
    throw error
  }
  return 'accepted'
}

describe('checkSignInMessage', () => {
  it('reads the nonce and expiry of a good text', () => {
    const checked = checkSignInMessage(signInMessage({ accountId: account }), account, rules)
    expect(checked).toEqual({
      domain: 'probono.example',
      nonce: '00112233445566778899aabbccddeeff',
      expiresAt: Date.parse('2026-12-05T18:05:00.000Z'),
    })
    expect(SIGN_IN_TITLE).toBe('Probono sign-in')
  })

  it('refuses a domain that is not allowed', () => {
    expect(refusal(signInMessage({ accountId: account, domain: 'evil.example' }))).toBe(
      'message_invalid',
    )
  })

  it('refuses another account, title, network or version', () => {
    expect(refusal(signInMessage({ accountId: '0.0.6006' }))).toBe('message_invalid')
    expect(refusal(signInMessage({ accountId: account, title: 'Probono upload' }))).toBe(
      'message_invalid',
    )
    expect(refusal(signInMessage({ accountId: account, network: 'hedera:mainnet' }))).toBe(
      'message_invalid',
    )
    expect(refusal(signInMessage({ accountId: account, version: '2' }))).toBe('message_invalid')
  })

  it('refuses a text that is not lines of ASCII or misses a line', () => {
    expect(refusal('hello')).toBe('message_invalid')
    expect(refusal(signInMessage({ accountId: account }).replace('Nonce:', 'Nonse:'))).toBe(
      'message_invalid',
    )
    expect(refusal(`${signInMessage({ accountId: account })}\nExtra: é`)).toBe('message_invalid')
  })

  it('refuses an expired text, one not yet issued, and times more than 10 minutes apart', () => {
    const late = { ...rules, now: Date.parse('2026-12-05T18:05:01.000Z') }
    expect(refusal(signInMessage({ accountId: account }), account, late)).toBe('message_expired')
    const early = { ...rules, now: Date.parse('2026-12-05T17:58:00.000Z') }
    expect(refusal(signInMessage({ accountId: account }), account, early)).toBe('message_expired')
    const issuedAt = new Date('2026-12-05T18:00:00.000Z')
    const wide = signInMessage({
      accountId: account,
      issuedAt,
      expiresAt: new Date(issuedAt.getTime() + 10 * 60_000 + 1_000),
    })
    expect(refusal(wide)).toBe('message_expired')
  })

  it('builds the text from its template byte for byte', () => {
    const template = [
      '<domain> wants you to sign in to Probono with your Hedera account:',
      '<accountId>',
      '',
      'Probono sign-in',
      '',
      'Network: hedera:testnet',
      'Version: 1',
      'Nonce: <nonce>',
      'Issued At: <time>',
      'Expiration Time: <time>',
    ].join('\n')
    const built = buildSignInText({
      domain: '<domain>',
      accountId: '<accountId>',
      nonce: '<nonce>',
      issuedAt: '<time>',
      expiresAt: '<time>',
    })
    expect(Buffer.from(built)).toEqual(Buffer.from(template))
    const real = buildSignInText({
      domain: 'probono.example',
      accountId: account,
      nonce: '00112233445566778899aabbccddeeff',
      issuedAt: '2026-12-05T18:00:00.000Z',
      expiresAt: '2026-12-05T18:05:00.000Z',
    })
    expect(real).toBe(signInMessage({ accountId: account }))
    expect(refusal(real)).toBe('accepted')
  })

  it('refuses a nonce that is not 32 lowercase hex characters', () => {
    for (const nonce of [
      '00112233445566778899AABBCCDDEEFF',
      '00112233445566778899aabbccddee',
      '00112233445566778899aabbccddeeff00',
      'zz112233445566778899aabbccddeeff',
    ]) {
      expect(refusal(signInMessage({ accountId: account, nonce }))).toBe('message_invalid')
    }
  })

  it('refuses times not in the toISOString form', () => {
    const good = signInMessage({ accountId: account })
    for (const [from, to] of [
      ['Issued At: 2026-12-05T18:00:00.000Z', 'Issued At: 2026-12-05T18:00:00Z'],
      ['Issued At: 2026-12-05T18:00:00.000Z', 'Issued At: 2026-12-05T18:00:00.000+00:00'],
      ['Expiration Time: 2026-12-05T18:05:00.000Z', 'Expiration Time: 2026-12-05T18:05:00.0Z'],
      ['Expiration Time: 2026-12-05T18:05:00.000Z', 'Expiration Time: 2026-02-30T18:05:00.000Z'],
    ]) {
      expect(refusal(good.replace(from as string, to as string))).toBe('message_invalid')
    }
  })

  it('refuses an extra, a missing or a reordered line, and a trailing newline', () => {
    const lines = signInMessage({ accountId: account }).split('\n')
    const extra = [...lines.slice(0, 7), 'Chain: 296', ...lines.slice(7)]
    const missing = lines.filter((line) => !line.startsWith('Version:'))
    const reordered = [...lines.slice(0, 5), lines[6], lines[5], ...lines.slice(7)]
    for (const text of [extra, missing, reordered].map((each) => each.join('\n'))) {
      expect(refusal(text)).toBe('message_invalid')
    }
    expect(refusal(`${lines.join('\n')}\n`)).toBe('message_invalid')
    expect(refusal(lines.join('\r\n'))).toBe('message_invalid')
  })

  it('refuses another wording of the first line and non-ASCII text', () => {
    const good = signInMessage({ accountId: account })
    expect(refusal(good.replace('sign in to Probono', 'log in to Probono'))).toBe('message_invalid')
    expect(refusal(good.replace('Probono sign-in', 'Probono sign\u2011in'))).toBe('message_invalid')
    expect(refusal(good.replace('probono.example', 'pröbono.example'))).toBe('message_invalid')
  })
})
