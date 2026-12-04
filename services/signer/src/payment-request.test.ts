import { PrivateKey } from '@hiero-ledger/sdk'
import { canonicalBytes } from '@probono/shared'
import { describe, expect, it } from 'vitest'
import {
  isStale,
  type PaymentRequest,
  PaymentRequestError,
  parsePaymentRequest,
  verifyLabSignature,
} from './payment-request.ts'

const valid: PaymentRequest = {
  requestId: 'req-0001',
  grantId: 'grant-0011223344556677',
  provider: 'node-1.probono.eth',
  model: 'test-model',
  amount: '10000',
  asset: '0.0.429274',
  payTo: '0.0.11718303',
  feePayer: '0.0.7162784',
  requestedAt: 1_796_375_473,
}

function refusalOf(body: unknown): { status: number; code: string } {
  try {
    parsePaymentRequest(body)
  } catch (error) {
    if (error instanceof PaymentRequestError) return { status: error.status, code: error.code }
    throw error
  }
  throw new Error('the body was accepted')
}

function hexSignature(key: PrivateKey, body: unknown): string {
  return Buffer.from(key.sign(canonicalBytes(body))).toString('hex')
}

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

  it.each(malformed)('refuses %s with 400 invalid_request', (_name, body) => {
    expect(refusalOf(body)).toEqual({ status: 400, code: 'invalid_request' })
  })
})

describe('verifyLabSignature', () => {
  const ed25519 = PrivateKey.generateED25519()
  const ecdsa = PrivateKey.generateECDSA()

  it('accepts an ED25519 signature over the canonical JSON of the body', () => {
    expect(
      verifyLabSignature(valid, hexSignature(ed25519, valid), ed25519.publicKey.toStringRaw()),
    ).toBe(true)
  })

  it('accepts an ECDSA signature from a compressed key', () => {
    expect(
      verifyLabSignature(valid, hexSignature(ecdsa, valid), ecdsa.publicKey.toStringRaw()),
    ).toBe(true)
  })

  it('does not depend on the order the caller wrote the fields in', () => {
    const reordered = Object.fromEntries(Object.entries(valid).reverse()) as PaymentRequest
    expect(
      verifyLabSignature(reordered, hexSignature(ed25519, valid), ed25519.publicKey.toStringRaw()),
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
      verifyLabSignature(valid, hexSignature(other, valid), ed25519.publicKey.toStringRaw()),
    ).toBe(false)
  })

  it('refuses a signature over a different body', () => {
    const signature = hexSignature(ed25519, { ...valid, amount: '1' })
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
