import { PrivateKey, PublicKey, Transaction } from '@hiero-ledger/sdk'
import { config } from '@probono/shared'
import { describe, expect, it } from 'vitest'
import {
  appendUnknownField,
  editEntries,
  GRANT_ACCOUNT,
  nodeAccountField,
  resignEvery,
  rewriteCopy,
  signerMadePayment,
  withoutNodeAccount,
} from '../test/support/grant-payments.ts'
import { countersignPayment, type ExpectedPayment } from './countersign.ts'
import { ToolsError } from './errors.ts'

const policy = PrivateKey.generateED25519()
const lab = PrivateKey.generateED25519()
const outsider = PrivateKey.generateED25519()
const PAY_TO = '0.0.11718303'

const expected: ExpectedPayment = {
  grantAccountId: GRANT_ACCOUNT,
  payTo: PAY_TO,
  tokenId: config.usdc.tokenId,
  amount: 10_000n,
  feePayer: config.facilitator.feePayer,
}

async function refusal(bytes: Uint8Array, nowMs = Date.now()): Promise<string> {
  try {
    await countersignPayment(bytes, expected, policy.publicKey, lab, nowMs)
  } catch (error) {
    if (error instanceof ToolsError) return error.reason
    throw error
  }
  throw new Error('the payment was countersigned')
}

function honest(overrides: Partial<Parameters<typeof signerMadePayment>[0]> = {}) {
  return signerMadePayment({ payTo: PAY_TO, amount: 10_000n, signers: [policy], ...overrides })
}

describe('countersignPayment', () => {
  it('countersigns an honest payment on every node copy with the lab key', async () => {
    const signed = await countersignPayment(
      await honest(),
      expected,
      policy.publicKey,
      lab,
      Date.now(),
    )
    const transaction = Transaction.fromBytes(signed.transactionBytes)
    expect(policy.publicKey.verifyTransaction(transaction)).toBe(true)
    expect(lab.publicKey.verifyTransaction(transaction)).toBe(true)
    expect(signed.transactionId).toMatch(/^0\.0\.7162784-\d+-\d{9}$/)
  })

  it('refuses a tampered node copy as node_copies_differ', async () => {
    const tampered = rewriteCopy(await honest(), 3, appendUnknownField, policy)
    expect(await refusal(tampered)).toBe('node_copies_differ')
  })

  it('refuses a changed payee as transfer_mismatch', async () => {
    expect(await refusal(await honest({ payTo: '0.0.9999999' }))).toBe('transfer_mismatch')
  })

  it('refuses a changed amount as transfer_mismatch', async () => {
    expect(await refusal(await honest({ amount: 10_001n }))).toBe('transfer_mismatch')
  })

  it('refuses another grant account as transfer_mismatch', async () => {
    expect(await refusal(await honest({ grantAccountId: '0.0.5555' }))).toBe('transfer_mismatch')
  })

  it('refuses another token as transfer_mismatch', async () => {
    expect(await refusal(await honest({ tokenId: '0.0.5556' }))).toBe('transfer_mismatch')
  })

  it('refuses another validity duration as transfer_mismatch', async () => {
    expect(await refusal(await honest({ validSeconds: 180 }))).toBe('transfer_mismatch')
  })

  it('refuses another fee payer as fee_payer_mismatch', async () => {
    expect(await refusal(await honest({ feePayer: '0.0.9185802' }))).toBe('fee_payer_mismatch')
  })

  it('refuses a valid start more than 10 s in the future', async () => {
    const now = Date.now()
    const bytes = await honest({ validStart: new Date(now + 11_000) })
    expect(await refusal(bytes, now)).toBe('valid_start_in_future')
  })

  it('accepts a valid start 10 s in the future', async () => {
    const now = Date.now()
    const bytes = await honest({ validStart: new Date(now + 10_000) })
    await expect(
      countersignPayment(bytes, expected, policy.publicKey, lab, now),
    ).resolves.toBeDefined()
  })

  it('refuses less than 30 s of validity left', async () => {
    const now = Date.now()
    const bytes = await honest({ validStart: new Date(now - 91_000) })
    expect(await refusal(bytes, now)).toBe('validity_too_short')
  })

  it('refuses bytes the policy key did not sign', async () => {
    expect(await refusal(await honest({ signers: [] }))).toBe('policy_signature_missing')
  })

  it('refuses bytes signed by another key instead of the policy key', async () => {
    expect(await refusal(await honest({ signers: [outsider] }))).toBe('policy_signature_missing')
  })

  it('refuses a policy signature that covers only some node copies', async () => {
    const bytes = rewriteCopy(await honest({ signers: [] }), 0, (body) => body, policy)
    expect(await refusal(bytes)).toBe('policy_signature_missing')
  })

  it('refuses an extra signature by the lab key', async () => {
    expect(await refusal(await honest({ signers: [policy, lab] }))).toBe('unexpected_signature')
  })

  it('refuses an extra signature by an outside key', async () => {
    expect(await refusal(await honest({ signers: [policy, outsider] }))).toBe(
      'unexpected_signature',
    )
  })

  it('refuses bytes that are not a transaction list as payment_invalid', async () => {
    expect(await refusal(Uint8Array.from([1, 2, 3]))).toBe('payment_invalid')
  })

  it('puts no key material in the refusal', async () => {
    const error = await countersignPayment(
      await honest({ signers: [policy, lab] }),
      expected,
      policy.publicKey,
      lab,
      Date.now(),
    ).catch((caught: unknown) => caught)
    const text = `${String(error)} ${JSON.stringify(error)}`
    expect(text).not.toContain(lab.toStringDer())
    expect(text).not.toContain(lab.toStringRaw())
  })

  it('checks against the policy key it is given', async () => {
    const otherPolicy = PublicKey.fromStringED25519(outsider.publicKey.toStringRaw())
    await expect(
      countersignPayment(await honest(), expected, otherPolicy, lab, Date.now()),
    ).rejects.toMatchObject({ reason: 'policy_signature_missing' })
  })

  it('refuses a copy that carries a body outside its signed bytes', async () => {
    const bytes = editEntries(await honest(), (entries) => {
      const [first] = entries
      if (first) first.bodyBytes = Uint8Array.from([1, 2, 3])
    })
    expect(await refusal(bytes)).toBe('payment_invalid')
  })

  it('refuses a copy that carries signatures outside its signed bytes', async () => {
    const bytes = editEntries(await honest(), (entries) => {
      const [first] = entries
      if (first) first.sigMap = { sigPair: [] }
    })
    expect(await refusal(bytes)).toBe('payment_invalid')
  })

  it('refuses an empty transaction list', async () => {
    const bytes = editEntries(await honest(), (entries) => {
      entries.length = 0
    })
    expect(await refusal(bytes)).toBe('payment_invalid')
  })

  it('refuses two copies for the same node', async () => {
    const bytes = editEntries(await honest(), (entries) => {
      const [first] = entries
      if (first) entries[1] = first
    })
    expect(await refusal(bytes)).toBe('node_copies_differ')
  })

  it('refuses a copy that names its node twice', async () => {
    const doubled = rewriteCopy(
      await honest(),
      3,
      (body) => Buffer.concat([body, nodeAccountField(99)]),
      policy,
    )
    expect(await refusal(doubled)).toBe('node_copies_differ')
  })

  it('refuses a copy that names no node', async () => {
    const bytes = rewriteCopy(await honest(), 0, withoutNodeAccount, policy)
    expect(await refusal(bytes)).toBe('payment_invalid')
  })

  it('refuses a signature under the policy key prefix that does not verify', async () => {
    const forged = resignEvery(await honest({ signers: [] }), () => [
      { pubKeyPrefix: policy.publicKey.toBytesRaw(), ed25519: new Uint8Array(64).fill(7) },
    ])
    expect(await refusal(forged)).toBe('policy_signature_missing')
  })

  it('refuses a policy signature over another body', async () => {
    const forged = resignEvery(await honest({ signers: [] }), () => [
      {
        pubKeyPrefix: policy.publicKey.toBytesRaw(),
        ed25519: policy.sign(Uint8Array.from([1, 2, 3])),
      },
    ])
    expect(await refusal(forged)).toBe('policy_signature_missing')
  })

  it('refuses two policy signatures on one copy', async () => {
    const doubled = resignEvery(await honest({ signers: [] }), (body) => {
      const pair = { pubKeyPrefix: policy.publicKey.toBytesRaw(), ed25519: policy.sign(body) }
      return [pair, pair]
    })
    expect(await refusal(doubled)).toBe('policy_signature_missing')
  })

  it('reports a missing policy signature before an extra one', async () => {
    const both = resignEvery(await honest({ signers: [] }), (body) => [
      { pubKeyPrefix: policy.publicKey.toBytesRaw(), ed25519: new Uint8Array(64) },
      { pubKeyPrefix: outsider.publicKey.toBytesRaw(), ed25519: outsider.sign(body) },
    ])
    expect(await refusal(both)).toBe('policy_signature_missing')
  })
})
