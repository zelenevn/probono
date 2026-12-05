import { describe, expect, it } from 'vitest'
import { payloadProblems } from '../../../worker/applications'
import { formHash, parseApplicationMessage } from './message'
import { applicationMessage, cleanForm, payloadText, toPayload } from './payload'

const draft = {
  role: 'donor' as const,
  form: cleanForm({
    donorName: '  Northwind Science Fund ',
    website: 'https://northwind.example.org',
    email: 'grants@northwind.example.org',
    label: 'northwind',
    agentAccount: '0.0.4823200 ',
    researchFields: 'genomics, rare disease',
    budgetHbar: '2500',
    note: 'Ünïcode is fine in the form.',
  }),
  ensName: 'northwind.donors.probono.eth',
  agentAccount: '0.0.4823200',
  accountId: '0.0.4823001',
  domain: 'localhost:5174',
  now: new Date('2026-12-05T10:00:00Z'),
  nonce: 'feedfacefeedfacefeedfacefeedface',
}

describe('application payload', () => {
  it('trims the form before hashing and sending', () => {
    expect(draft.form.donorName).toBe('Northwind Science Fund')
    expect(draft.form.agentAccount).toBe('0.0.4823200')
  })

  it('binds the form, accounts and a 10-minute window into the message', async () => {
    const message = await applicationMessage(draft)
    const parsed = parseApplicationMessage(message)
    expect(parsed).toMatchObject({
      Role: 'donor',
      'Requested name': 'northwind.donors.probono.eth',
      'Applicant account': '0.0.4823001',
      'Agent account': '0.0.4823200',
      Network: 'hedera:testnet',
      'Form hash': await formHash(draft.form),
      Nonce: draft.nonce,
      'Issued At': '2026-12-05T10:00:00.000Z',
      'Expiration Time': '2026-12-05T10:10:00.000Z',
    })
    expect(message.split('\n')[0]).toBe(
      'localhost:5174 wants you to sign a Probono application with your Hedera account:',
    )
  })

  it('has exactly the agreed keys and passes the Worker shape check', async () => {
    const message = await applicationMessage(draft)
    const payload = toPayload(draft, message, 'CgQKAhgDEgA=')
    expect(Object.keys(payload).sort()).toEqual([
      'accountId',
      'form',
      'message',
      'role',
      'signatureMap',
    ])
    expect(payload).toMatchObject({ role: 'donor', accountId: '0.0.4823001' })
    expect(payloadProblems(JSON.parse(payloadText(payload)))).toEqual([])
  })
})
