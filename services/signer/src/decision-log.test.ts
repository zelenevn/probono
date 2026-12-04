import { type Message, type TopicMessage, validateMessage } from '@probono/shared'
import { describe, expect, it } from 'vitest'
import { paymentRefusals } from './decide-payment.ts'
import {
  decisionMessage,
  RESTORE_LOOKBACK_SECONDS,
  RESTORE_WAIT_MS,
  reservationsFromLog,
  restoreReservations,
} from './decision-log.ts'
import type { PaymentRequest } from './payment-request.ts'

const OPERATOR = '0.0.700'
const STRANGER = '0.0.999'
const FEE_PAYER = '0.0.7162784'
const GRANT_ID = 'grant-log-0001'
const OTHER_GRANT = 'grant-log-0002'
const NOW = 1_796_375_600
const resolved = { account: '0.0.11718303', status: 'active', block: 7_123_456 }

const request: PaymentRequest = {
  requestId: 'req-0001',
  grantId: GRANT_ID,
  provider: 'node-1.probono.eth',
  model: 'small',
  amount: '10000',
  asset: '0.0.429274',
  payTo: resolved.account,
  feePayer: FEE_PAYER,
  requestedAt: NOW,
}

describe('decisionMessage', () => {
  it('describes an approval with the resolved account, its block and the transaction', () => {
    const txId = `${FEE_PAYER}-1796375473-285836711`
    const message = decisionMessage(request, { approved: true, amount: 10_000n, resolved }, txId)
    expect(message).toEqual({
      v: 1,
      type: 'policy.decision',
      grantId: GRANT_ID,
      provider: 'node-1.probono.eth',
      resolvedAccount: resolved.account,
      ensBlock: resolved.block,
      amount: '10000',
      approved: true,
      txId,
    })
    expect(validateMessage(message).ok).toBe(true)
  })

  it('describes a refusal before the name was looked up without an account', () => {
    const message = decisionMessage(request, {
      approved: false,
      reason: 'wrong_asset',
      resolved: null,
    })
    expect(message).toEqual({
      v: 1,
      type: 'policy.decision',
      grantId: GRANT_ID,
      provider: 'node-1.probono.eth',
      amount: '10000',
      approved: false,
      reason: 'wrong_asset',
    })
  })

  it('describes a refusal after the name was looked up with the account and block', () => {
    const message = decisionMessage(request, {
      approved: false,
      reason: 'payee_mismatch',
      resolved,
    })
    expect(message).toMatchObject({ resolvedAccount: resolved.account, ensBlock: resolved.block })
  })

  it.each(paymentRefusals)('gives a valid policy.decision for %s', (reason) => {
    const message = decisionMessage(
      { ...request, amount: '0' },
      { approved: false, reason, resolved },
    )
    expect(validateMessage(message)).toMatchObject({ ok: true })
  })
})

function logged(message: Message, payer = OPERATOR, at = NOW - 10): TopicMessage {
  return { sequenceNumber: at, consensusTimestamp: `${at}.000000000`, payer, message }
}

function approval(grantId: string, txId: string, amount = '10000'): Message {
  return {
    v: 1,
    type: 'policy.decision',
    grantId,
    provider: 'node-1.probono.eth',
    resolvedAccount: resolved.account,
    ensBlock: resolved.block,
    amount,
    approved: true,
    txId,
  }
}

const recentTx = `${FEE_PAYER}-${NOW - 20}-000000001`
const isOurs = (grantId: string) => grantId === GRANT_ID

describe('reservationsFromLog', () => {
  it('rebuilds a reservation from an approved decision the operator posted', () => {
    expect(
      reservationsFromLog([logged(approval(GRANT_ID, recentTx, '7000'))], {
        operatorAccountId: OPERATOR,
        isOurGrant: isOurs,
        now: NOW,
      }),
    ).toEqual([
      { grantId: GRANT_ID, transactionId: recentTx, amount: 7_000n, lapsesAt: NOW - 20 + 136 },
    ])
  })

  it('ignores refusals, other payers, other grants, other types and lapsed payments', () => {
    const lapsedTx = `${FEE_PAYER}-${NOW - 136}-000000000`
    const entries = [
      logged({
        v: 1,
        type: 'policy.decision',
        grantId: GRANT_ID,
        provider: 'node-1.probono.eth',
        amount: '1',
        approved: false,
        reason: 'over_budget',
      }),
      logged(approval(GRANT_ID, `${FEE_PAYER}-${NOW - 20}-000000002`), STRANGER),
      logged(approval(OTHER_GRANT, `${FEE_PAYER}-${NOW - 20}-000000003`)),
      logged({
        v: 1,
        type: 'grant.result',
        grantId: GRANT_ID,
        resultUri: 'https://x.org/r',
        resultHash: 'b'.repeat(64),
      }),
      logged(approval(GRANT_ID, lapsedTx)),
    ]
    expect(
      reservationsFromLog(entries, { operatorAccountId: OPERATOR, isOurGrant: isOurs, now: NOW }),
    ).toEqual([])
  })

  it.each([
    ['whose lapsesAt equals now', `${FEE_PAYER}-${NOW - 135}-000000000`, NOW],
    ['with nanoseconds in its valid start', `${FEE_PAYER}-${NOW - 135}-000000001`, NOW + 1],
  ])('keeps a payment %s', (_name, txId, lapsesAt) => {
    expect(
      reservationsFromLog([logged(approval(GRANT_ID, txId))], {
        operatorAccountId: OPERATOR,
        isOurGrant: isOurs,
        now: NOW,
      }),
    ).toEqual([{ grantId: GRANT_ID, transactionId: txId, amount: 10_000n, lapsesAt }])
  })

  it('drops a payment one second after it lapsed', () => {
    const txId = `${FEE_PAYER}-${NOW - 136}-000000000`
    expect(
      reservationsFromLog([logged(approval(GRANT_ID, txId))], {
        operatorAccountId: OPERATOR,
        isOurGrant: isOurs,
        now: NOW,
      }),
    ).toEqual([])
  })

  it('counts a transaction logged twice once', () => {
    const entries = [logged(approval(GRANT_ID, recentTx)), logged(approval(GRANT_ID, recentTx))]
    expect(
      reservationsFromLog(entries, { operatorAccountId: OPERATOR, isOurGrant: isOurs, now: NOW }),
    ).toHaveLength(1)
  })
})

describe('restoreReservations', () => {
  it('waits ten seconds, then reads the decisions of the last 135 seconds', async () => {
    const events: string[] = []
    const restored = await restoreReservations({
      wait: async (ms) => {
        events.push(`wait ${ms}`)
      },
      now: () => NOW,
      readSince: async (fromTimestamp) => {
        events.push(`read from ${fromTimestamp}`)
        return [logged(approval(GRANT_ID, recentTx))]
      },
      operatorAccountId: OPERATOR,
      isOurGrant: isOurs,
    })
    expect(RESTORE_WAIT_MS).toBe(10_000)
    expect(RESTORE_LOOKBACK_SECONDS).toBe(135)
    expect(events).toEqual(['wait 10000', `read from ${NOW - 135}.000000000`])
    expect(restored.map((reservation) => reservation.transactionId)).toEqual([recentTx])
  })

  it('fails when the log cannot be read, so the service does not start without it', async () => {
    await expect(
      restoreReservations({
        wait: async () => undefined,
        now: () => NOW,
        readSince: async () => {
          throw new Error('Mirror Node down')
        },
        operatorAccountId: OPERATOR,
        isOurGrant: isOurs,
      }),
    ).rejects.toThrow('Mirror Node down')
  })
})
