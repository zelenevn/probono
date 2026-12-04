import { PrivateKey } from '@hiero-ledger/sdk'
import { describe, expect, it } from 'vitest'
import { labSignature, paymentRequest, requestRefusal } from '../test/support/payments.ts'
import {
  isStale,
  type PaymentRequest,
  parsePaymentRequest,
  verifyLabSignature,
} from './payment-request.ts'

const valid: PaymentRequest = paymentRequest()

describe('parsePaymentRequest', () => {
  it('accepts a well-formed request', () => {
    expect(parsePaymentRequest(valid)).toEqual(valid)
  })

  it('accepts a provider name of exactly 80 characters', () => {
    const provider = `${'a'.repeat(76)}.eth`
    expect(parsePaymentRequest({ ...valid, provider }).provider).toBe(provider)
  })

  it('accepts a zero amount, which the decision refuses', () => {
    expect(parsePaymentRequest({ ...valid, amount: '0' }).amount).toBe('0')
  })

  const malformed: [string, unknown][] = [
    ['not an object', [valid]],
    ['null', null],
    ['a missing field', { ...valid, payTo: undefined }],
    ['an unknown field', { ...valid, memo: 'x' }],
    ['a bad requestId', { ...valid, requestId: 'Req 1' }],
    ['a bad grantId', { ...valid, grantId: 'G' }],
    ['a provider that is not an ENS name', { ...valid, provider: 'node-1' }],
    ['a provider name over 80 characters', { ...valid, provider: `${'a'.repeat(77)}.eth` }],
    ['an empty model', { ...valid, model: '' }],
    ['a model over 64 characters', { ...valid, model: 'm'.repeat(65) }],
    ['a numeric amount', { ...valid, amount: 10_000 }],
    ['a negative amount', { ...valid, amount: '-1' }],
    ['a decimal amount', { ...valid, amount: '0.01' }],
    ['an amount with a leading zero', { ...valid, amount: '010' }],
    ['a bad asset', { ...valid, asset: 'USDC' }],
    ['a bad payTo', { ...valid, payTo: '0.0.0' }],
    ['a bad feePayer', { ...valid, feePayer: '7162784' }],
    ['a string requestedAt', { ...valid, requestedAt: '1796375473' }],
    ['a fractional requestedAt', { ...valid, requestedAt: 1.5 }],
    ['a negative requestedAt', { ...valid, requestedAt: -1 }],
  ]

  it.each(malformed)('refuses %s with invalid_request', async (_name, body) => {
    await expect(requestRefusal(() => parsePaymentRequest(body))).resolves.toBe('invalid_request')
  })
})

describe('verifyLabSignature', () => {
  const ed25519 = PrivateKey.generateED25519()
  const ecdsa = PrivateKey.generateECDSA()

  it('accepts an ED25519 signature over the canonical JSON of the body', () => {
    expect(
      verifyLabSignature(valid, labSignature(valid, ed25519), ed25519.publicKey.toStringRaw()),
    ).toBe(true)
  })

  it('accepts an ECDSA signature from a compressed key', () => {
    expect(
      verifyLabSignature(valid, labSignature(valid, ecdsa), ecdsa.publicKey.toStringRaw()),
    ).toBe(true)
  })

  it('does not depend on the order the caller wrote the fields in', () => {
    const reordered = Object.fromEntries(Object.entries(valid).reverse()) as PaymentRequest
    expect(
      verifyLabSignature(reordered, labSignature(valid, ed25519), ed25519.publicKey.toStringRaw()),
    ).toBe(true)
  })

  it('refuses a missing signature', () => {
    expect(verifyLabSignature(valid, undefined, ed25519.publicKey.toStringRaw())).toBe(false)
  })

  it('refuses a signature that is not hex', () => {
    expect(verifyLabSignature(valid, 'zz'.repeat(64), ed25519.publicKey.toStringRaw())).toBe(false)
  })

  it('refuses a signature by another key', () => {
    const other = PrivateKey.generateED25519()
    expect(
      verifyLabSignature(valid, labSignature(valid, other), ed25519.publicKey.toStringRaw()),
    ).toBe(false)
  })

  it('refuses a signature over a different body', () => {
    const signature = labSignature({ ...valid, amount: '1' }, ed25519)
    expect(verifyLabSignature(valid, signature, ed25519.publicKey.toStringRaw())).toBe(false)
  })
})

describe('isStale', () => {
  const now = 1_000_000

  it.each([
    [now, false],
    [now - 60, false],
    [now + 60, false],
    [now - 61, true],
    [now + 61, true],
  ])('requestedAt %i is stale: %s', (requestedAt, stale) => {
    expect(isStale(requestedAt, now)).toBe(stale)
  })
})
