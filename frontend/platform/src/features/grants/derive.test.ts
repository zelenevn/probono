import { describe, expect, it } from 'vitest'
import type { MirrorTopicMessage, MirrorTransaction } from '../payments/model'
import {
  type Credit,
  checkAuthor,
  type Debit,
  deriveGrant,
  type GrantInputs,
  ledgerMoves,
  namesToResolve,
  openGrants,
} from './derive'
import { decodeTopic, type FeedMessage, type GrantRequest } from './messages'

const TOPIC = '0.0.11726411'
const USDC = '0.0.429274'
const LAB = 'genomics.labs.probono.eth'
const LAB_ACCOUNT = '0.0.5001'
const GRANT = '0.0.6001'
const PROVIDER = '0.0.7001'
const DONOR_A = '0.0.8001'
const DONOR_B = '0.0.8002'

// Times in seconds from an arbitrary start; fundBy at +1000 s, spendBy at +5000 s.
const T0 = 1_796_390_000
const ms = (sec: number) => (T0 + sec) * 1000

const request = (over: Partial<GrantRequest> = {}): GrantRequest => ({
  v: 1,
  type: 'grant.request',
  grantId: 'grant-0001',
  lab: LAB,
  title: 'Test grant',
  specUri: 'https://example.org/spec.md',
  specHash: 'c'.repeat(64),
  plan: [
    { provider: 'open-models.providers.probono.eth', model: 'm', calls: 2, unitPrice: '10000' },
  ],
  budget: '20000',
  fundBy: T0 + 1000,
  spendBy: T0 + 5000,
  account: GRANT,
  ...over,
})

let seq = 0
function msg<B extends FeedMessage['body']>(
  body: B,
  payer = LAB_ACCOUNT,
  atSec = 0,
): FeedMessage<B> {
  seq += 1
  return {
    topicId: TOPIC,
    sequence: seq,
    consensusTimestamp: `${T0 + atSec}.000000000`,
    consensusAt: ms(atSec),
    payer,
    body,
  }
}

const labAccounts = new Map<string, string | null>([[LAB, LAB_ACCOUNT]])

const credit = (
  atSec: number,
  amount: bigint,
  from = DONOR_A,
  txId = `${from}-${T0 + atSec}-000000001`,
): Credit => ({
  txId,
  at: ms(atSec),
  from,
  amount,
})
const debit = (atSec: number, amount: bigint, to: string | null): Debit => ({
  txId: `${GRANT}-${T0 + atSec}-000000002`,
  consensusTimestamp: `${T0 + atSec}.000000000`,
  at: ms(atSec),
  to,
  amount,
})

function derive(over: Partial<GrantInputs> & { req?: Partial<GrantRequest> } = {}) {
  const { req, ...rest } = over
  const opening = {
    request: msg(request(req), LAB_ACCOUNT, 0) as FeedMessage<GrantRequest>,
    author: { verified: true as const, labAccount: LAB_ACCOUNT },
  }
  const credits = rest.credits ?? []
  const debits = rest.debits ?? []
  const received = credits.reduce((s, c) => s + c.amount, 0n)
  const out = debits.reduce((s, d) => s + d.amount, 0n)
  return deriveGrant({
    opening,
    feed: [opening.request],
    credits,
    debits,
    balance: received - out,
    providerAccounts: new Set([PROVIDER]),
    accounts: labAccounts,
    now: ms(10),
    ...rest,
  })
}

describe('grant state', () => {
  it('stays open while short of budget before fundBy, with spending off', () => {
    const g = derive({ credits: [credit(5, 5000n)] })
    expect(g.status).toBe('open')
    expect(g.accepted).toBe(5000n)
    expect(g.spent).toBe(0n)
    expect(g.fundedAt).toBeNull()
    expect(g.warnings).toEqual([])
  })

  it('becomes active when accepted contributions reach the budget by fundBy', () => {
    const g = derive({ credits: [credit(5, 12000n), credit(8, 8000n, DONOR_B)] })
    expect(g.status).toBe('active')
    expect(g.fundedAt).toBe(ms(8))
    expect(g.accepted).toBe(20000n)
    expect(g.excess).toBe(0n)
  })

  it('accepts a contribution arriving exactly at fundBy', () => {
    const g = derive({ credits: [credit(1000, 20000n)], now: ms(1001) })
    expect(g.status).toBe('active')
  })

  it('is refunded when fundBy passes short of budget, and everything is due back', () => {
    const g = derive({ credits: [credit(5, 5000n), credit(6, 3000n, DONOR_B)], now: ms(1001) })
    expect(g.status).toBe('refunded')
    expect(g.closedAt).toBe(ms(1000))
    expect(g.closedBy).toBe('fundBy')
    expect(g.refundDue).toBe(8000n)
  })

  it('counts debits back to contributors as refunds', () => {
    const g = derive({
      credits: [credit(5, 5000n), credit(6, 3000n, DONOR_B)],
      debits: [debit(1100, 5000n, DONOR_A), debit(1101, 3000n, DONOR_B)],
      now: ms(1200),
    })
    expect(g.status).toBe('refunded')
    expect(g.refunded).toBe(8000n)
    expect(g.refundDue).toBe(0n)
    expect(g.warnings).toEqual([])
  })

  it('treats a refunded grant with no money as refunded with nothing due', () => {
    const g = derive({ now: ms(1001) })
    expect(g.status).toBe('refunded')
    expect(g.received).toBe(0n)
    expect(g.refundDue).toBe(0n)
  })

  it('accepts only the gap to budget and marks the overshoot as excess', () => {
    const g = derive({ credits: [credit(5, 10000n), credit(6, 15000n, DONOR_B)] })
    expect(g.status).toBe('active')
    expect(g.accepted).toBe(20000n)
    expect(g.excess).toBe(5000n)
    expect(g.contributions.map((c) => [c.accepted, c.excess, c.excessReason])).toEqual([
      [10000n, 0n, null],
      [10000n, 5000n, 'over-budget'],
    ])
    expect(g.refundDue).toBe(5000n)
  })

  it('marks money after funding and after fundBy as excess', () => {
    const afterFunding = derive({ credits: [credit(5, 20000n), credit(6, 1000n, DONOR_B)] })
    expect(afterFunding.contributions[1]?.excessReason).toBe('after-funding')
    expect(afterFunding.excess).toBe(1000n)

    const late = derive({
      credits: [credit(5, 5000n), credit(1001, 15000n, DONOR_B)],
      now: ms(1002),
    })
    expect(late.status).toBe('refunded')
    expect(late.accepted).toBe(5000n)
    expect(late.contributions[1]?.excessReason).toBe('late')
    expect(late.refundDue).toBe(20000n)
  })

  it('closes on a grant.result from the lab after activation', () => {
    const funded = [credit(5, 20000n)]
    const opening = {
      request: msg(request(), LAB_ACCOUNT, 0) as FeedMessage<GrantRequest>,
      author: { verified: true as const, labAccount: LAB_ACCOUNT },
    }
    const result = (payer: string, at: number) =>
      msg(
        {
          v: 1,
          type: 'grant.result',
          grantId: 'grant-0001',
          resultUri: 'https://x/r',
          resultHash: 'a'.repeat(64),
        },
        payer,
        at,
      )
    const early = result(LAB_ACCOUNT, 3)
    const stranger = result('0.0.9999', 20)
    const real = result(LAB_ACCOUNT, 30)
    const g = deriveGrant({
      opening,
      feed: [opening.request, early, stranger, real],
      credits: funded,
      debits: [debit(10, 15000n, PROVIDER)],
      balance: 5000n,
      providerAccounts: new Set([PROVIDER]),
      accounts: labAccounts,
      now: ms(40),
    })
    expect(g.status).toBe('closed')
    expect(g.closedBy).toBe('result')
    expect(g.closedAt).toBe(ms(30))
    expect(g.result?.sequence).toBe(real.sequence)
    expect(g.spent).toBe(15000n)
    expect(g.refundDue).toBe(5000n)
    expect(g.records.map((r) => r.body.type)).toEqual(['grant.request', 'grant.result'])
  })

  it('closes when spendBy passes, with the unspent balance due back', () => {
    const g = derive({
      credits: [credit(5, 20000n)],
      debits: [debit(100, 10000n, PROVIDER)],
      now: ms(5001),
    })
    expect(g.status).toBe('closed')
    expect(g.closedBy).toBe('spendBy')
    expect(g.closedAt).toBe(ms(5000))
    expect(g.refundDue).toBe(10000n)
  })
})

describe('ledger checks', () => {
  it('warns when received ≠ spent + refunded + balance', () => {
    const g = derive({ credits: [credit(5, 20000n)], balance: 19000n })
    expect(g.warnings).toEqual([
      { kind: 'invariant', received: 20000n, spent: 0n, refunded: 0n, balance: 19000n },
    ])
  })

  it('flags a debit to an account that is neither provider nor donor', () => {
    const g = derive({
      credits: [credit(5, 20000n)],
      debits: [debit(10, 1000n, '0.0.4242')],
    })
    expect(g.other).toBe(1000n)
    expect(g.warnings.map((w) => w.kind)).toEqual(['other-debit', 'invariant'])
  })

  it('flags provider payments made while the grant was not active', () => {
    const g = derive({ credits: [credit(5, 5000n)], debits: [debit(6, 1000n, PROVIDER)] })
    expect(g.status).toBe('open')
    expect(g.warnings).toEqual([{ kind: 'spend-outside-window', txId: debit(6, 0n, null).txId }])
  })

  it('reads USDC credits and debits of the grant account from Mirror Node transactions', () => {
    const tx = (
      id: string,
      at: number,
      moves: [string, number][],
      result = 'SUCCESS',
      token = USDC,
    ): MirrorTransaction => ({
      transaction_id: id,
      consensus_timestamp: `${T0 + at}.000000001`,
      result,
      token_transfers: moves.map(([account, amount]) => ({ token_id: token, account, amount })),
    })
    const { credits, debits } = ledgerMoves(
      [
        tx('0.0.8001-1-000000001', 2, [
          [DONOR_A, -10000],
          [GRANT, 10000],
        ]),
        tx('0.0.8001-1-000000002', 1, [
          [DONOR_B, -15000],
          [GRANT, 15000],
        ]),
        tx(
          '0.0.8001-1-000000003',
          3,
          [
            [DONOR_A, -500],
            [GRANT, 500],
          ],
          'INSUFFICIENT_TOKEN_BALANCE',
        ),
        tx(
          '0.0.8001-1-000000004',
          4,
          [
            [DONOR_A, -500],
            [GRANT, 500],
          ],
          'SUCCESS',
          '0.0.1',
        ),
        tx('0.0.6001-1-000000005', 5, [
          [GRANT, -7000],
          [PROVIDER, 7000],
        ]),
        tx('0.0.6001-1-000000005', 5, [
          [GRANT, -7000],
          [PROVIDER, 7000],
        ]),
      ],
      GRANT,
      USDC,
    )
    expect(credits.map((c) => [c.from, c.amount])).toEqual([
      [DONOR_B, 15000n],
      [DONOR_A, 10000n],
    ])
    expect(debits.map((d) => [d.to, d.amount])).toEqual([[PROVIDER, 7000n]])
  })

  it('annotates a contribution with a grant.funding from the owner of the donor name', () => {
    const donor = 'alice.donors.probono.eth'
    const c = credit(5, 20000n)
    const funding = (payer: string) =>
      msg(
        {
          v: 1,
          type: 'grant.funding',
          grantId: 'grant-0001',
          donor,
          amount: '20000',
          txId: c.txId,
          checks: { labName: true, accountKey: true, providers: true, budget: true, mandate: true },
        },
        payer,
        6,
      )
    const opening = {
      request: msg(request(), LAB_ACCOUNT, 0) as FeedMessage<GrantRequest>,
      author: { verified: true as const, labAccount: LAB_ACCOUNT },
    }
    const forged = funding('0.0.9999')
    const real = funding(DONOR_A)
    const g = deriveGrant({
      opening,
      feed: [opening.request, forged, real],
      credits: [c],
      debits: [],
      balance: 20000n,
      providerAccounts: new Set(),
      accounts: new Map([[donor, DONOR_A]]),
      now: ms(10),
    })
    expect(g.contributions[0]?.donorName).toBe(donor)
    expect(g.contributions[0]?.funding?.sequence).toBe(real.sequence)
    expect(namesToResolve([forged])).toEqual([donor])
  })
})

describe('authorship and identity', () => {
  it('verifies only labs.probono.eth names whose hedera.account posted the request', () => {
    const accounts = new Map<string, string | null>([
      [LAB, LAB_ACCOUNT],
      ['empty.labs.probono.eth', null],
    ])
    expect(checkAuthor(LAB, LAB_ACCOUNT, accounts)).toEqual({
      verified: true,
      labAccount: LAB_ACCOUNT,
    })
    expect(checkAuthor('lab-signer-test.probono.eth', '0.0.11728963', accounts)).toMatchObject({
      verified: false,
      reason: 'not-under-labs',
    })
    expect(checkAuthor('a.b.labs.probono.eth', LAB_ACCOUNT, accounts)).toMatchObject({
      reason: 'not-under-labs',
    })
    expect(checkAuthor('empty.labs.probono.eth', LAB_ACCOUNT, accounts)).toMatchObject({
      reason: 'unresolved',
    })
    expect(checkAuthor('ghost.labs.probono.eth', LAB_ACCOUNT, accounts)).toMatchObject({
      reason: 'unresolved',
    })
    expect(checkAuthor(LAB, '0.0.9999', accounts)).toEqual({
      verified: false,
      reason: 'account-mismatch',
      labAccount: LAB_ACCOUNT,
    })
  })

  it('opens a grant with the first verified request per grantId and account', () => {
    const first = msg(request())
    const sameId = msg(request({ account: '0.0.6002' }))
    const sameAccount = msg(request({ grantId: 'grant-0002' }))
    const squatter = msg(request({ grantId: 'grant-0003', account: '0.0.6003' }), '0.0.9999')
    const shadow = msg(request({ account: '0.0.6004' }), '0.0.9999')
    const laterReal = msg(request({ grantId: 'grant-0003', account: '0.0.6003' }))
    const r = openGrants([laterReal, squatter, shadow, sameAccount, sameId, first], labAccounts)
    expect(r.verified.map((o) => o.request.sequence)).toEqual([first.sequence, laterReal.sequence])
    // A stranger cannot block the lab's own grant ID, and is not shown under a verified ID.
    expect(r.unverified).toEqual([])
    expect(r.duplicates).toBe(4)
    expect(namesToResolve([first])).toEqual([LAB])
  })

  it('keeps unverified requests for the disclosure, first per grantId', () => {
    const a = msg(request({ lab: 'lab-signer-test.probono.eth' }), '0.0.11728963')
    const b = msg(
      request({ lab: 'lab-signer-test.probono.eth', account: '0.0.6009' }),
      '0.0.11728963',
    )
    const r = openGrants([a, b], labAccounts)
    expect(r.verified).toEqual([])
    expect(r.unverified.map((o) => [o.request.sequence, o.author])).toEqual([
      [a.sequence, { verified: false, reason: 'not-under-labs', labAccount: null }],
    ])
    expect(r.duplicates).toBe(1)
  })
})

describe('decoding the topics', () => {
  const b64 = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)))
  const raw = (
    n: number,
    message: string,
    extra: Partial<MirrorTopicMessage> = {},
  ): MirrorTopicMessage => ({
    sequence_number: n,
    consensus_timestamp: `${T0 + n}.000000000`,
    payer_account_id: LAB_ACCOUNT,
    message,
    ...extra,
  })

  it('validates every message and counts junk as ignored without throwing', () => {
    const good = request()
    const { messages, ignored } = decodeTopic(
      TOPIC,
      [
        raw(1, b64(JSON.stringify(good))),
        raw(2, '%%% not base64'),
        raw(3, b64('{not json')),
        raw(4, b64(JSON.stringify({ v: 1, type: 'spam' }))),
        raw(5, b64(JSON.stringify({ ...good, budget: '1' }))), // budget ≠ plan
        raw(6, b64(JSON.stringify({ ...good, fundBy: good.spendBy + 1 }))), // deadline order
        raw(7, b64(JSON.stringify({ ...good, extra: true }))), // unknown field
        raw(8, b64(JSON.stringify(good)), { chunk_info: { number: 1, total: 2 } }),
        raw(9, b64(JSON.stringify({ v: 1, type: 'treasury.decision' }))), // other reader's type
        raw(10, b64(JSON.stringify({ ...good, v: 2 }))),
        raw(11, b64('null')),
        raw(12, b64(JSON.stringify({ ...good, type: 'usage.receipt' }))), // wrong topic
      ],
      ['grant.request', 'grant.funding', 'grant.result', 'grant.closed'],
    )
    expect(messages.map((m) => m.sequence)).toEqual([1])
    expect(messages[0]?.body).toEqual(good)
    expect(ignored).toBe(10)
  })

  it('decodes the real signer-test request from the request feed', () => {
    const body =
      '{"account":"0.0.11728969","budget":"20000","fundBy":1796392307,"grantId":"grant-bf5599b2d4d33f01","lab":"lab-signer-test.probono.eth","plan":[{"calls":2,"model":"test-model","provider":"node-1.probono.eth","unitPrice":"10000"}],"specHash":"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc","specUri":"https://example.org/specs/signer-network-test.md","spendBy":1796395907,"title":"Policy signer network test","type":"grant.request","v":1}'
    const { messages, ignored } = decodeTopic(
      TOPIC,
      [raw(1, b64(body), { payer_account_id: '0.0.11728963' })],
      ['grant.request'],
    )
    expect(ignored).toBe(0)
    const r = openGrants(messages, new Map())
    expect(r.unverified[0]?.author).toMatchObject({ reason: 'not-under-labs' })
  })
})
