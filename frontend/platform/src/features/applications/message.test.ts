import { describe, expect, it } from 'vitest'
import {
  buildApplicationMessage,
  canonicalJson,
  formHash,
  type MessageFields,
  newNonce,
  parseApplicationMessage,
  sha256Hex,
} from './message'

const fields: MessageFields = {
  domain: 'probono-platform.dadlidursl.workers.dev',
  role: 'lab',
  ensName: 'genomics-lab.labs.probono.eth',
  applicantAccount: '0.0.4823001',
  agentAccount: '0.0.4823117',
  network: 'hedera:testnet',
  formHash: 'sha256:abc123',
  nonce: '00112233445566778899aabbccddeeff',
  issuedAt: new Date('2026-12-05T10:00:00.000Z'),
}

describe('buildApplicationMessage', () => {
  it('writes the EIP-4361-like lines in a fixed order', () => {
    expect(buildApplicationMessage(fields)).toBe(
      [
        'probono-platform.dadlidursl.workers.dev wants you to sign a Probono application with your Hedera account:',
        '0.0.4823001',
        '',
        'Probono application',
        '',
        'Role: lab',
        'Requested name: genomics-lab.labs.probono.eth',
        'Applicant account: 0.0.4823001',
        'Agent account: 0.0.4823117',
        'Network: hedera:testnet',
        'Form hash: sha256:abc123',
        'Version: 1',
        'Nonce: 00112233445566778899aabbccddeeff',
        'Issued At: 2026-12-05T10:00:00.000Z',
        'Expiration Time: 2026-12-05T10:10:00.000Z',
      ].join('\n'),
    )
  })

  it('round-trips through parseApplicationMessage', () => {
    const parsed = parseApplicationMessage(buildApplicationMessage(fields))
    expect(parsed).toMatchObject({
      Role: 'lab',
      'Requested name': 'genomics-lab.labs.probono.eth',
      'Agent account': '0.0.4823117',
      'Expiration Time': '2026-12-05T10:10:00.000Z',
    })
    expect(parseApplicationMessage('hello')).toBeNull()
  })

  it('rejects non-ASCII or multi-line fields', () => {
    expect(() => buildApplicationMessage({ ...fields, ensName: 'gén.labs.probono.eth' })).toThrow(
      /Requested name/,
    )
    expect(() =>
      buildApplicationMessage({ ...fields, agentAccount: '0.0.1\nRole: donor' }),
    ).toThrow(/Agent account/)
    expect(() => buildApplicationMessage({ ...fields, nonce: '' })).toThrow(/nonce/)
  })
})

describe('form hashing', () => {
  it('sorts keys so field order does not change the hash', async () => {
    expect(canonicalJson({ b: '2', a: { d: 1, c: [{ f: 1, e: 2 }] } })).toBe(
      '{"a":{"c":[{"e":2,"f":1}],"d":1},"b":"2"}',
    )
    expect(await formHash({ a: '1', b: 'é' })).toBe(await formHash({ b: 'é', a: '1' }))
  })

  it('uses SHA-256 over UTF-8', async () => {
    expect(await sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    )
    expect(await formHash({})).toBe(`sha256:${await sha256Hex('{}')}`)
  })

  it('makes fresh 128-bit nonces', () => {
    const a = newNonce()
    expect(a).toMatch(/^[0-9a-f]{32}$/)
    expect(newNonce()).not.toBe(a)
  })
})

describe('application template (byte for byte)', () => {
  it('matches the contract sample', () => {
    const expected =
      'localhost:5174 wants you to sign a Probono application with your Hedera account:\n' +
      '0.0.4823001\n\nProbono application\n\n' +
      'Role: provider\n' +
      'Requested name: node-a.providers.probono.eth\n' +
      'Applicant account: 0.0.4823001\n' +
      'Agent account: 0.0.4823001\n' +
      'Network: hedera:testnet\n' +
      'Form hash: sha256:' +
      'b'.repeat(64) +
      '\n' +
      'Version: 1\n' +
      'Nonce: 0123456789abcdef0123456789abcdef\n' +
      'Issued At: 2026-12-05T18:00:00.000Z\n' +
      'Expiration Time: 2026-12-05T18:10:00.000Z'
    const text = buildApplicationMessage({
      domain: 'localhost:5174',
      role: 'provider',
      ensName: 'node-a.providers.probono.eth',
      applicantAccount: '0.0.4823001',
      agentAccount: '0.0.4823001',
      network: 'hedera:testnet',
      formHash: `sha256:${'b'.repeat(64)}`,
      nonce: '0123456789abcdef0123456789abcdef',
      issuedAt: new Date('2026-12-05T18:00:00.000Z'),
    })
    expect(new TextEncoder().encode(text)).toEqual(new TextEncoder().encode(expected))
  })
})
