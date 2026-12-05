import { describe, expect, it } from 'vitest'
import { signInMessage } from '../test/support/wallet.ts'
import { HttpError } from './errors.ts'
import { checkSignInMessage, SIGN_IN_TITLE } from './sign-in-message.ts'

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
})
