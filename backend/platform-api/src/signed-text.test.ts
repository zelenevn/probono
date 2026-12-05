import { describe, expect, it } from 'vitest'
import {
  applicationTemplate,
  buildSignedText,
  checkTimes,
  isNonce,
  parseSignedText,
  readTime,
  uploadTemplate,
} from './signed-text.ts'

const uploadFields = {
  Kind: 'spec',
  Grant: 'grant-0011223344556677',
  'SHA-256': 'ab'.repeat(32),
  Network: 'hedera:testnet',
  Version: '1',
  Nonce: '0123456789abcdef0123456789abcdef',
  'Issued At': '2026-12-05T18:22:00.000Z',
  'Expiration Time': '2026-12-05T18:32:00.000Z',
}

const uploadLiteral = `platform.example:8443 wants you to sign a Probono upload with your Hedera account:
0.0.1001

Probono upload

Kind: spec
Grant: grant-0011223344556677
SHA-256: abababababababababababababababababababababababababababababababab
Network: hedera:testnet
Version: 1
Nonce: 0123456789abcdef0123456789abcdef
Issued At: 2026-12-05T18:22:00.000Z
Expiration Time: 2026-12-05T18:32:00.000Z`

type FrontendFields = {
  domain: string
  role: string
  ensName: string
  applicantAccount: string
  agentAccount: string
  network: string
  formHash: string
  nonce: string
  issuedAt: Date
  expiresAt: Date
}

function buildApplicationMessageCopy(fields: FrontendFields): string {
  return [
    `${fields.domain} wants you to sign a Probono application with your Hedera account:`,
    fields.applicantAccount,
    '',
    'Probono application',
    '',
    `Role: ${fields.role}`,
    `Requested name: ${fields.ensName}`,
    `Applicant account: ${fields.applicantAccount}`,
    `Agent account: ${fields.agentAccount}`,
    `Network: ${fields.network}`,
    `Form hash: ${fields.formHash}`,
    `Version: ${'1'}`,
    `Nonce: ${fields.nonce}`,
    `Issued At: ${fields.issuedAt.toISOString()}`,
    `Expiration Time: ${fields.expiresAt.toISOString()}`,
  ].join('\n')
}

const frontendFields: FrontendFields = {
  domain: 'localhost:5173',
  role: 'lab',
  ensName: 'amr-lab.labs.probono.eth',
  applicantAccount: '0.0.1001',
  agentAccount: '0.0.1002',
  network: 'hedera:testnet',
  formHash: `sha256:${'cd'.repeat(32)}`,
  nonce: 'fedcba9876543210fedcba9876543210',
  issuedAt: new Date('2026-12-05T18:22:00.000Z'),
  expiresAt: new Date('2026-12-05T18:32:00.000Z'),
}

describe('the upload template', () => {
  it('builds the text byte for byte as agreed', () => {
    expect(buildSignedText(uploadTemplate, 'platform.example:8443', '0.0.1001', uploadFields)).toBe(
      uploadLiteral,
    )
  })

  it('parses the agreed text back', () => {
    expect(parseSignedText(uploadLiteral, uploadTemplate)).toEqual({
      domain: 'platform.example:8443',
      account: '0.0.1001',
      fields: uploadFields,
    })
  })
})

describe('the application template', () => {
  it('is exactly what buildApplicationMessage in the frontend builds', () => {
    const text = buildApplicationMessageCopy(frontendFields)
    const parsed = parseSignedText(text, applicationTemplate)
    expect(parsed).toEqual({
      domain: 'localhost:5173',
      account: '0.0.1001',
      fields: {
        Role: 'lab',
        'Requested name': 'amr-lab.labs.probono.eth',
        'Applicant account': '0.0.1001',
        'Agent account': '0.0.1002',
        Network: 'hedera:testnet',
        'Form hash': `sha256:${'cd'.repeat(32)}`,
        Version: '1',
        Nonce: 'fedcba9876543210fedcba9876543210',
        'Issued At': '2026-12-05T18:22:00.000Z',
        'Expiration Time': '2026-12-05T18:32:00.000Z',
      },
    })
    expect(
      buildSignedText(applicationTemplate, 'localhost:5173', '0.0.1001', parsed?.fields ?? {}),
    ).toBe(text)
  })
})

describe('parseSignedText', () => {
  const lines = uploadLiteral.split('\n')

  it('refuses an extra, missing or reordered line', () => {
    expect(parseSignedText(`${uploadLiteral}\nExtra: line`, uploadTemplate)).toBeNull()
    expect(parseSignedText(lines.filter((_, i) => i !== 6).join('\n'), uploadTemplate)).toBeNull()
    const reordered = [...lines]
    reordered[5] = lines[6] ?? ''
    reordered[6] = lines[5] ?? ''
    expect(parseSignedText(reordered.join('\n'), uploadTemplate)).toBeNull()
  })

  it('refuses a trailing newline, carriage returns, non-ASCII and another title', () => {
    expect(parseSignedText(`${uploadLiteral}\n`, uploadTemplate)).toBeNull()
    expect(parseSignedText(uploadLiteral.replace(/\n/g, '\r\n'), uploadTemplate)).toBeNull()
    expect(
      parseSignedText(uploadLiteral.replace('Kind: spec', 'Kind: spéc'), uploadTemplate),
    ).toBeNull()
    expect(parseSignedText(uploadLiteral, applicationTemplate)).toBeNull()
    expect(
      parseSignedText(
        uploadLiteral.replace('wants you to sign', 'asks you to sign'),
        uploadTemplate,
      ),
    ).toBeNull()
    expect(
      parseSignedText(uploadLiteral.replace('Kind: spec', 'Kind: '), uploadTemplate),
    ).toBeNull()
  })
})

describe('nonces and times', () => {
  it('accepts only 32 lowercase hex characters as a nonce', () => {
    expect(isNonce('0123456789abcdef0123456789abcdef')).toBe(true)
    expect(isNonce('0123456789ABCDEF0123456789ABCDEF')).toBe(false)
    expect(isNonce('0123456789abcdef')).toBe(false)
  })

  it('reads only the toISOString form', () => {
    expect(readTime('2026-12-05T18:22:00.000Z')).toBe(Date.parse('2026-12-05T18:22:00.000Z'))
    expect(readTime('2026-12-05T18:22:00Z')).toBeNull()
    expect(readTime('2026-02-30T18:22:00.000Z')).toBeNull()
    expect(readTime(1_796_493_400)).toBeNull()
    expect(readTime('yesterday')).toBeNull()
  })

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
})
