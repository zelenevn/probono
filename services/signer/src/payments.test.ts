import { PrivateKey } from '@hiero-ledger/sdk'
import {
  canonicalBytes,
  type GrantRequest,
  type PolicyDecision,
  type TopicMessage,
  validateMessage,
} from '@probono/shared'
import { describe, expect, it } from 'vitest'
import { deriveGrantState, type GrantLedger, type UsdcTransfer } from './grant-state.ts'
import type { PaymentRequest } from './payment-request.ts'
import { PaymentRequestError } from './payment-request.ts'
import type { PreparedTransfer, TransferSpec } from './payment-transfer.ts'
import { DecisionNotPublishedError, type PaymentAnswer, paymentDesk } from './payments.ts'
import type { GrantRecord } from './registry.ts'
import { ReservationStore } from './reservations.ts'

const GRANT = '0.0.500'
const LAB = '0.0.600'
const OPERATOR = '0.0.700'
const DONOR = '0.0.801'
const FEE_PAYER = '0.0.7162784'
const USDC = '0.0.429274'
const PAYEE = '0.0.11718303'
const GRANT_ID = 'grant-pay-0001'
const OTHER_GRANT_ID = 'grant-pay-0002'
const START = 1_796_375_000

const labKey = PrivateKey.generateED25519()
const records: GrantRecord[] = [GRANT_ID, OTHER_GRANT_ID].map((grantId, index) => ({
  grantId,
  accountId: `0.0.${500 + index}`,
  labGrantKey: labKey.publicKey.toStringRaw(),
  labAccountId: LAB,
}))

function terms(grantId: string, account: string): GrantRequest {
  return {
    v: 1,
    type: 'grant.request',
    grantId,
    lab: 'lab-a.probono.eth',
    title: 'Payments test',
    specUri: 'https://example.org/spec.md',
    specHash: 'a'.repeat(64),
    plan: [{ provider: 'node-1.probono.eth', model: 'small', calls: 2, unitPrice: '10000' }],
    budget: '20000',
    fundBy: START + 1_000,
    spendBy: START + 3_600,
    account,
  }
}

function paymentOnLedger(transactionId: string, amount: bigint): UsdcTransfer {
  return {
    transactionId,
    consensusTimestamp: `${START + 5}.000000001`,
    movements: [
      { account: GRANT, amount: -amount },
      { account: PAYEE, amount },
    ],
  }
}

function ledgerOf(record: GrantRecord, payments: UsdcTransfer[], now: number): GrantLedger {
  const request: TopicMessage = {
    sequenceNumber: 1,
    consensusTimestamp: `${START - 100}.000000000`,
    payer: LAB,
    message: terms(record.grantId, record.accountId),
  }
  const funding: UsdcTransfer = {
    transactionId: `${DONOR}-${START - 50}-000000000`,
    consensusTimestamp: `${START - 50}.000000001`,
    movements: [
      { account: DONOR, amount: -20_000n },
      { account: record.accountId, amount: 20_000n },
    ],
  }
  return deriveGrantState({
    grant: record,
    parties: { operatorAccountId: OPERATOR, facilitatorFeePayer: FEE_PAYER },
    transfers: [funding, ...payments],
    messages: [request],
    balance: 0n,
    now,
  })
}

type Fixture = ReturnType<typeof fixture>

function fixture() {
  let clock = START
  let counter = 0
  const published: PolicyDecision[] = []
  const events: string[] = []
  const settled: UsdcTransfer[] = []
  const reservations = new ReservationStore()
  let publishFails = false
  let signingFails = false
  const specs: TransferSpec[] = []
  let ledgerGate: Promise<void> | null = null
  let ledgerLoads = 0
  const desk = paymentDesk({
    findGrant: (grantId) => records.find((record) => record.grantId === grantId),
    loadLedger: async (record) => {
      ledgerLoads += 1
      if (ledgerGate && record.grantId === GRANT_ID) await ledgerGate
      return ledgerOf(record, settled, clock)
    },
    reservations,
    resolve: async () => ({ account: PAYEE, status: 'active', block: 7_123_456 }),
    prepareTransfer: (spec: TransferSpec): PreparedTransfer => {
      specs.push(spec)
      counter += 1
      const transactionId = `${FEE_PAYER}-${clock - 5}-${String(counter).padStart(9, '0')}`
      events.push(`prepare ${transactionId}`)
      return {
        transactionId,
        lapsesAt: clock - 5 + 136,
        signedBase64: async () => {
          if (signingFails) throw new Error('signing failed')
          events.push(`sign ${transactionId}`)
          return Buffer.from(`${transactionId} ${spec.amount}`).toString('base64')
        },
      }
    },
    publish: async (message) => {
      await Promise.resolve()
      if (publishFails) throw new Error('HCS submit failed')
      expect(validateMessage(message)).toMatchObject({ ok: true })
      published.push(message)
      events.push(`publish ${message.approved ? message.txId : message.reason}`)
    },
    now: () => clock,
    usdcTokenId: USDC,
    facilitatorFeePayer: FEE_PAYER,
    perCallCap: null,
    log: () => undefined,
  })
  return {
    desk,
    specs,
    published,
    events,
    reservations,
    settled,
    advance: (seconds: number) => {
      clock += seconds
    },
    now: () => clock,
    failPublishing: (fails: boolean) => {
      publishFails = fails
    },
    failSigning: (fails: boolean) => {
      signingFails = fails
    },
    holdLedger: (gate: Promise<void> | null) => {
      ledgerGate = gate
    },
    ledgerLoads: () => ledgerLoads,
  }
}

function body(f: Fixture, overrides: Partial<PaymentRequest> = {}): PaymentRequest {
  return {
    requestId: `req-${Math.random().toString(16).slice(2, 10)}`,
    grantId: GRANT_ID,
    provider: 'node-1.probono.eth',
    model: 'small',
    amount: '10000',
    asset: USDC,
    payTo: PAYEE,
    feePayer: FEE_PAYER,
    requestedAt: f.now(),
    ...overrides,
  }
}

function signed(request: unknown, key = labKey): string {
  return Buffer.from(key.sign(canonicalBytes(request))).toString('hex')
}

function ask(f: Fixture, request: PaymentRequest): Promise<PaymentAnswer> {
  return f.desk(request, signed(request))
}

async function refusal(promise: Promise<unknown>): Promise<{ status: number; code: string }> {
  try {
    await promise
  } catch (error) {
    if (error instanceof PaymentRequestError) return { status: error.status, code: error.code }
    throw error
  }
  throw new Error('the request was answered')
}

describe('paymentDesk', () => {
  it('approves, reserves, publishes and then returns the signed transfer', async () => {
    const f = fixture()
    const answer = await ask(f, body(f))
    const transactionId = `${FEE_PAYER}-${START - 5}-000000001`
    expect(answer).toEqual({
      approved: true,
      transactionId,
      transaction: Buffer.from(`${transactionId} 10000`).toString('base64'),
      lapsesAt: START + 131,
    })
    expect(f.reservations.forGrant(GRANT_ID)).toEqual([
      { grantId: GRANT_ID, transactionId, amount: 10_000n, lapsesAt: START + 131 },
    ])
    expect(f.published).toEqual([
      {
        v: 1,
        type: 'policy.decision',
        grantId: GRANT_ID,
        provider: 'node-1.probono.eth',
        resolvedAccount: PAYEE,
        ensBlock: 7_123_456,
        amount: '10000',
        approved: true,
        txId: transactionId,
      },
    ])
    expect(f.events).toEqual([
      `prepare ${transactionId}`,
      `sign ${transactionId}`,
      `publish ${transactionId}`,
    ])
  })

  it.each([
    [GRANT_ID, '0.0.500'],
    [OTHER_GRANT_ID, '0.0.501'],
  ])(
    'builds the transfer for %s from its own account and the checked values',
    async (grantId, account) => {
      const f = fixture()
      await expect(ask(f, body(f, { grantId, amount: '7000' }))).resolves.toMatchObject({
        approved: true,
      })
      expect(f.specs).toEqual([
        {
          grantAccountId: account,
          payTo: PAYEE,
          amount: 7_000n,
          tokenId: USDC,
          feePayer: FEE_PAYER,
        },
      ])
    },
  )

  describe('when the transfer cannot be signed', () => {
    it('returns an error, publishes nothing and keeps nothing reserved', async () => {
      const f = fixture()
      f.failSigning(true)
      await expect(ask(f, body(f))).rejects.toThrow('signing failed')
      expect(f.published).toEqual([])
      expect(f.reservations.all()).toEqual([])
    })

    it('lets the same requestId be decided again', async () => {
      const f = fixture()
      const request = body(f)
      f.failSigning(true)
      await expect(ask(f, request)).rejects.toThrow('signing failed')
      f.failSigning(false)
      await expect(ask(f, request)).resolves.toMatchObject({ approved: true })
      expect(f.reservations.all()).toHaveLength(1)
      expect(f.published).toHaveLength(1)
    })
  })

  it('refuses with a reason code, publishes the refusal and reserves nothing', async () => {
    const f = fixture()
    await expect(ask(f, body(f, { amount: '10001' }))).resolves.toEqual({
      approved: false,
      reason: 'amount_above_unit_price',
    })
    expect(f.published).toMatchObject([{ approved: false, reason: 'amount_above_unit_price' }])
    expect(f.reservations.all()).toEqual([])
  })

  describe('requests that are not authenticated', () => {
    const cases: [string, (f: Fixture) => Promise<unknown>, { status: number; code: string }][] = [
      [
        'a malformed body',
        (f) => f.desk({ ...body(f), amount: 1 }, signed({ ...body(f), amount: 1 })),
        { status: 400, code: 'invalid_request' },
      ],
      [
        'an unsigned request',
        (f) => f.desk(body(f), undefined),
        { status: 401, code: 'unauthorized' },
      ],
      [
        'a request signed by another key',
        (f) => {
          const request = body(f)
          return f.desk(request, signed(request, PrivateKey.generateED25519()))
        },
        { status: 401, code: 'unauthorized' },
      ],
      [
        'a signature over another body',
        (f) => f.desk(body(f), signed(body(f, { amount: '1' }))),
        { status: 401, code: 'unauthorized' },
      ],
      [
        'a grant this service did not open',
        (f) => ask(f, body(f, { grantId: 'grant-unknown-01' })),
        { status: 401, code: 'unauthorized' },
      ],
      [
        'a request from more than 60 seconds ago',
        (f) => ask(f, body(f, { requestedAt: f.now() - 61 })),
        { status: 400, code: 'stale_request' },
      ],
      [
        'a request from more than 60 seconds ahead',
        (f) => ask(f, body(f, { requestedAt: f.now() + 61 })),
        { status: 400, code: 'stale_request' },
      ],
    ]

    it.each(cases)('rejects %s, publishes nothing and reserves nothing', async (_n, send, want) => {
      const f = fixture()
      expect(await refusal(send(f))).toEqual(want)
      expect(f.published).toEqual([])
      expect(f.reservations.all()).toEqual([])
      expect(f.ledgerLoads()).toBe(0)
    })

    it('says the same thing for an unknown grant and a wrong signature', async () => {
      const f = fixture()
      const unknown = ask(f, body(f, { grantId: 'grant-unknown-01' })).catch((error) => error)
      const request = body(f)
      const wrong = f.desk(request, signed(request, PrivateKey.generateED25519())).catch((e) => e)
      expect((await unknown).message).toBe((await wrong).message)
    })
  })

  it('approves exactly two of five simultaneous requests against room for two', async () => {
    const f = fixture()
    const answers = await Promise.all(Array.from({ length: 5 }, () => ask(f, body(f))))
    expect(answers.filter((answer) => answer.approved)).toHaveLength(2)
    expect(answers.filter((answer) => !answer.approved)).toEqual(
      Array.from({ length: 3 }, () => ({ approved: false, reason: 'over_budget' })),
    )
    expect(f.published).toHaveLength(5)
    const approvedIds = answers.flatMap((answer) => (answer.approved ? [answer.transactionId] : []))
    const reservedIds = f.reservations.forGrant(GRANT_ID).map((held) => held.transactionId)
    const publishedIds = f.published.flatMap((message) => (message.approved ? [message.txId] : []))
    expect(new Set(approvedIds).size).toBe(2)
    expect(new Set(reservedIds)).toEqual(new Set(approvedIds))
    expect(new Set(publishedIds)).toEqual(new Set(approvedIds))
    expect(reservedIds).toHaveLength(2)
    expect(publishedIds).toHaveLength(2)
  })

  it('does not make one grant wait for another', async () => {
    const f = fixture()
    let release: () => void = () => undefined
    f.holdLedger(
      new Promise((done) => {
        release = done
      }),
    )
    const held = ask(f, body(f))
    await expect(ask(f, body(f, { grantId: OTHER_GRANT_ID }))).resolves.toMatchObject({
      approved: true,
    })
    release()
    await expect(held).resolves.toMatchObject({ approved: true })
  })

  it('frees a reservation once it lapses', async () => {
    const f = fixture()
    await ask(f, body(f))
    await ask(f, body(f))
    await expect(ask(f, body(f))).resolves.toMatchObject({ reason: 'over_budget' })
    f.advance(132)
    await expect(ask(f, body(f))).resolves.toMatchObject({ approved: true })
    expect(f.reservations.forGrant(GRANT_ID)).toHaveLength(1)
  })

  it('counts a payment that reached the ledger as spent and no longer as reserved', async () => {
    const f = fixture()
    const first = await ask(f, body(f))
    if (!first.approved) throw new Error('expected an approval')
    f.settled.push(paymentOnLedger(first.transactionId, 10_000n))
    const second = await ask(f, body(f))
    expect(second).toMatchObject({ approved: true })
    expect(f.reservations.forGrant(GRANT_ID).map((held) => held.transactionId)).toEqual([
      second.approved ? second.transactionId : '',
    ])
    await expect(ask(f, body(f))).resolves.toMatchObject({ reason: 'over_budget' })
  })

  describe('a repeated requestId', () => {
    it('returns the first answer and reserves once', async () => {
      const f = fixture()
      const request = body(f)
      const first = await ask(f, request)
      f.advance(30)
      await expect(ask(f, request)).resolves.toEqual(first)
      expect(f.reservations.all()).toHaveLength(1)
      expect(f.published).toHaveLength(1)
    })

    it('returns the first answer to simultaneous repeats', async () => {
      const f = fixture()
      const request = body(f)
      const answers = await Promise.all([ask(f, request), ask(f, request), ask(f, request)])
      expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1)
      expect(f.reservations.all()).toHaveLength(1)
      expect(f.published).toHaveLength(1)
    })

    it('returns the first refusal without publishing it again', async () => {
      const f = fixture()
      const request = body(f, { model: 'large' })
      await ask(f, request)
      await expect(ask(f, request)).resolves.toEqual({ approved: false, reason: 'not_in_plan' })
      expect(f.published).toHaveLength(1)
    })

    it('is refused with a different body', async () => {
      const f = fixture()
      const request = body(f)
      await ask(f, request)
      expect(await refusal(ask(f, { ...request, amount: '9000' }))).toEqual({
        status: 409,
        code: 'request_id_reused',
      })
      expect(f.reservations.all()).toHaveLength(1)
      expect(f.published).toHaveLength(1)
    })

    it('is answered as stale once the first payment has lapsed', async () => {
      const f = fixture()
      const request = body(f)
      await ask(f, request)
      f.advance(140)
      expect(await refusal(ask(f, request))).toEqual({ status: 400, code: 'stale_request' })
    })
  })

  describe('when the decision cannot be published', () => {
    it('returns an error, no transfer, and keeps nothing reserved', async () => {
      const f = fixture()
      f.failPublishing(true)
      await expect(ask(f, body(f))).rejects.toThrow(DecisionNotPublishedError)
      expect(f.reservations.all()).toEqual([])
    })

    it('returns an error for a refusal too', async () => {
      const f = fixture()
      f.failPublishing(true)
      await expect(ask(f, body(f, { amount: '0' }))).rejects.toThrow(DecisionNotPublishedError)
    })

    it('lets the same requestId be decided again', async () => {
      const f = fixture()
      const request = body(f)
      f.failPublishing(true)
      await expect(ask(f, request)).rejects.toThrow(DecisionNotPublishedError)
      f.failPublishing(false)
      await expect(ask(f, request)).resolves.toMatchObject({ approved: true })
      expect(f.reservations.all()).toHaveLength(1)
    })

    it('frees the room for the next request', async () => {
      const f = fixture()
      f.failPublishing(true)
      await Promise.allSettled([ask(f, body(f)), ask(f, body(f))])
      f.failPublishing(false)
      const answers = await Promise.all([ask(f, body(f)), ask(f, body(f))])
      expect(answers.every((answer) => answer.approved)).toBe(true)
    })
  })

  describe('the rate limit', () => {
    async function decideMany(f: Fixture, grantId: string, count: number) {
      for (let index = 0; index < count; index += 1) {
        await ask(f, body(f, { grantId, amount: '0' }))
      }
    }

    it('answers 429 to the 121st decision for a grant within a minute', async () => {
      const f = fixture()
      await decideMany(f, GRANT_ID, 120)
      expect(f.published).toHaveLength(120)
      expect(await refusal(ask(f, body(f)))).toEqual({ status: 429, code: 'too_many_requests' })
      expect(f.published).toHaveLength(120)
      expect(f.reservations.all()).toEqual([])
    })

    it('does not count one grant against another', async () => {
      const f = fixture()
      await decideMany(f, GRANT_ID, 120)
      await expect(ask(f, body(f, { grantId: OTHER_GRANT_ID }))).resolves.toMatchObject({
        approved: true,
      })
    })

    it('allows decisions again once the minute has passed', async () => {
      const f = fixture()
      await decideMany(f, GRANT_ID, 120)
      f.advance(60)
      await expect(ask(f, body(f))).resolves.toMatchObject({ approved: true })
    })

    it('still answers a repeated requestId from memory at the limit', async () => {
      const f = fixture()
      const first = body(f)
      const answer = await ask(f, first)
      await decideMany(f, GRANT_ID, 119)
      await expect(ask(f, first)).resolves.toEqual(answer)
    })
  })

  it('publishes nothing and reserves nothing when the ledger cannot be read', async () => {
    const f = fixture()
    const failing = paymentDesk({
      findGrant: () => records[0],
      loadLedger: async () => {
        throw new Error('Mirror Node down')
      },
      reservations: f.reservations,
      resolve: async () => null,
      prepareTransfer: () => {
        throw new Error('not reached')
      },
      publish: async (message) => {
        f.published.push(message)
      },
      now: f.now,
      usdcTokenId: USDC,
      facilitatorFeePayer: FEE_PAYER,
      perCallCap: null,
      log: () => undefined,
    })
    const request = body(f)
    await expect(failing(request, signed(request))).rejects.toThrow('Mirror Node down')
    expect(f.published).toEqual([])
    expect(f.reservations.all()).toEqual([])
  })
})
