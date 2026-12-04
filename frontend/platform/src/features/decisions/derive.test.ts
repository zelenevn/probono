import { describe, expect, it } from 'vitest'
import approvedFixture from '../../../../../packages/shared/fixtures/treasury.decision/valid/approved.json'
import rejectedFixture from '../../../../../packages/shared/fixtures/treasury.decision/valid/rejected.json'
import swapFixture from '../../../../../packages/shared/fixtures/treasury.swap/valid/basic.json'
import type { MirrorTopicMessage } from '../payments/model'
import {
  checkDonor,
  deriveDecisions,
  donorNamesToResolve,
  ledgerSwap,
  minOutFloor,
  quotedRate,
  swapChecks,
} from './derive'
import {
  decodeTreasury,
  type TreasuryDecision,
  type TreasuryMessage,
  type TreasurySwap,
  treasuryDecision,
  treasurySwap,
} from './messages'

const TOPIC = '0.0.11726411'
const DONOR = 'donor-a.donors.probono.eth'
const DONOR_ACCOUNT = '0.0.11700642'
const OTHER = '0.0.9999'
const USDC = '0.0.429274'
const T0 = 1_796_375_000

// The shared fixtures use a donor outside donors.probono.eth; the feed requires the parent.
const approved = (over: Partial<TreasuryDecision> = {}): TreasuryDecision =>
  treasuryDecision.parse({ ...approvedFixture, donor: DONOR, ...over })
const rejected = (over: Partial<TreasuryDecision> = {}): TreasuryDecision =>
  treasuryDecision.parse({ ...rejectedFixture, donor: DONOR, ...over })
const swap = (over: Partial<TreasurySwap> = {}): TreasurySwap =>
  treasurySwap.parse({ ...swapFixture, ...over })

let seq = 0
function msg<B extends TreasuryDecision | TreasurySwap>(
  body: B,
  payer = DONOR_ACCOUNT,
): TreasuryMessage<B> {
  seq += 1
  return {
    topicId: TOPIC,
    sequence: seq,
    consensusTimestamp: `${T0 + seq}.000000000`,
    consensusAt: (T0 + seq) * 1000,
    payer,
    body,
  }
}

const accounts = new Map<string, string | null>([[DONOR, DONOR_ACCOUNT]])
const isDecision = (
  m: TreasuryMessage<TreasuryDecision | TreasurySwap>,
): m is TreasuryMessage<TreasuryDecision> => m.body.type === 'treasury.decision'
const isSwap = (
  m: TreasuryMessage<TreasuryDecision | TreasurySwap>,
): m is TreasuryMessage<TreasurySwap> => m.body.type === 'treasury.swap'
const derive = (feed: TreasuryMessage<TreasuryDecision | TreasurySwap>[], acc = accounts) =>
  deriveDecisions(feed.filter(isDecision), feed.filter(isSwap), acc)

describe('treasury message schemas', () => {
  it('accept the shared fixtures', () => {
    expect(treasuryDecision.safeParse(approvedFixture).success).toBe(true)
    expect(treasuryDecision.safeParse(rejectedFixture).success).toBe(true)
    expect(treasurySwap.safeParse(swapFixture).success).toBe(true)
  })

  it('reject contradictory decisions', () => {
    // approved ⇔ no failedRule
    expect(treasuryDecision.safeParse({ ...approvedFixture, failedRule: 'slippage' }).success).toBe(
      false,
    )
    const { failedRule: _, ...noRule } = rejectedFixture
    expect(treasuryDecision.safeParse(noRule).success).toBe(false)
  })

  it('rejects a swap below its own minimum out', () => {
    expect(treasurySwap.safeParse({ ...swapFixture, usdcOut: '1243749' }).success).toBe(false)
  })

  it('rejects extra fields, a string slippage limit and a bad action', () => {
    expect(treasuryDecision.safeParse({ ...approvedFixture, extra: 1 }).success).toBe(false)
    expect(treasuryDecision.safeParse({ ...approvedFixture, slippageLimit: '50' }).success).toBe(
      false,
    )
    expect(treasuryDecision.safeParse({ ...approvedFixture, action: 'swap_full' }).success).toBe(
      false,
    )
  })
})

describe('decodeTreasury', () => {
  const raw = (sequence: number, body: unknown, payer = DONOR_ACCOUNT): MirrorTopicMessage => ({
    sequence_number: sequence,
    consensus_timestamp: `${T0 + sequence}.000000001`,
    payer_account_id: payer,
    message: btoa(typeof body === 'string' ? body : JSON.stringify(body)),
  })

  it('counts junk and other message types, never throws', () => {
    const out = decodeTreasury(TOPIC, [
      raw(1, approved()),
      raw(2, 'not json {'),
      raw(3, { type: 'grant.request', grantId: 'x' }),
      raw(4, { type: 'treasury.decision', decisionId: 'td-9' }),
      raw(5, { hello: 'world' }),
      raw(6, swap()),
      { ...raw(7, approved()), chunk_info: { number: 1, total: 2 } },
      { ...raw(8, ''), message: '%%%' },
    ])
    expect(out.decisions.map((d) => d.sequence)).toEqual([1])
    expect(out.swaps.map((s) => s.sequence)).toEqual([6])
    expect(out.other).toBe(1)
    expect(out.invalid).toBe(5)
  })
})

describe('authorship', () => {
  it('needs a donors.probono.eth name whose hedera.account posted the decision', () => {
    expect(checkDonor(DONOR, DONOR_ACCOUNT, accounts)).toEqual({
      verified: true,
      donorAccount: DONOR_ACCOUNT,
    })
    expect(checkDonor('donor-a.probono.eth', DONOR_ACCOUNT, accounts)).toMatchObject({
      verified: false,
      reason: 'not-under-donors',
    })
    expect(checkDonor('x.donors.probono.eth', DONOR_ACCOUNT, accounts)).toMatchObject({
      verified: false,
      reason: 'unresolved',
    })
    expect(checkDonor(DONOR, OTHER, accounts)).toMatchObject({
      verified: false,
      reason: 'account-mismatch',
      donorAccount: DONOR_ACCOUNT,
    })
  })

  it('resolves only donor names', () => {
    const feed = [msg(approved()), msg(approved({ donor: 'donor-a.probono.eth' }))]
    expect(donorNamesToResolve(feed.filter(isDecision))).toEqual([DONOR])
  })
})

describe('deriveDecisions', () => {
  it('pairs an approved decision with its swap', () => {
    const d = msg(approved())
    const s = msg(swap())
    const out = derive([d, s])
    expect(out.verified).toHaveLength(1)
    expect(out.verified[0]?.swap).toBe(s)
    expect(out.verified[0]?.ignoredSwaps).toEqual([])
    expect(swapChecks(d.body, s.body)).toEqual([])
  })

  it('keeps a rejected decision with its failed rule and no swap', () => {
    const out = derive([msg(rejected())])
    expect(out.verified[0]?.record.body.verdict).toBe('rejected')
    expect(out.verified[0]?.record.body.failedRule).toBe('slippage')
    expect(out.verified[0]?.swap).toBeNull()
  })

  it('ignores and discloses a swap for a rejected decision', () => {
    const s = msg(swap({ decisionId: 'td-0002' }))
    const out = derive([msg(rejected()), s])
    expect(out.verified[0]?.swap).toBeNull()
    expect(out.verified[0]?.ignoredSwaps).toEqual([{ swap: s, reason: 'rejected-decision' }])
  })

  it('ignores a swap for an unknown decision', () => {
    const out = derive([msg(approved()), msg(swap({ decisionId: 'td-0404' }))])
    expect(out.verified[0]?.swap).toBeNull()
    expect(out.orphanSwaps.map((x) => x.reason)).toEqual(['unknown-decision'])
  })

  it('ignores a swap for a decision that proposed none', () => {
    const out = derive([msg(approved({ action: 'wait', amount: '0' })), msg(swap())])
    expect(out.verified[0]?.ignoredSwaps.map((x) => x.reason)).toEqual(['no-swap-proposed'])
  })

  it('ignores a swap from another account, or posted before its decision', () => {
    const early = msg(swap())
    const d = msg(approved())
    const foreign = msg(swap(), OTHER)
    const out = derive([early, d, foreign])
    expect(out.verified[0]?.swap).toBeNull()
    expect(out.verified[0]?.ignoredSwaps.map((x) => x.reason)).toEqual([
      'before-decision',
      'other-account',
    ])
  })

  it('counts only the first swap for a decision', () => {
    const d = msg(approved())
    const first = msg(swap())
    const second = msg(swap({ txId: '0.0.11700642-1796375200-000000001' }))
    const out = derive([d, first, second])
    expect(out.verified[0]?.swap).toBe(first)
    expect(out.verified[0]?.ignoredSwaps.map((x) => x.reason)).toEqual(['duplicate'])
  })

  it('lists an unverified donor apart and never matches its swap', () => {
    const d = msg(approved(), OTHER)
    const out = derive([d, msg(swap(), OTHER)])
    expect(out.verified).toEqual([])
    expect(out.unverified[0]?.author).toMatchObject({ verified: false, reason: 'account-mismatch' })
    expect(out.unverified[0]?.swap).toBeNull()
    expect(out.unverified[0]?.ignoredSwaps.map((x) => x.reason)).toEqual(['unverified-decision'])
  })

  it('lets the first valid decision win a duplicate decisionId', () => {
    const impostor = msg(rejected({ decisionId: 'td-0001' }), OTHER)
    const first = msg(approved())
    const repeat = msg(rejected({ decisionId: 'td-0001' }))
    const out = derive([impostor, first, repeat])
    expect(out.verified.map((d) => d.record)).toEqual([first])
    expect(out.unverified).toEqual([])
    expect(out.duplicates).toBe(2)
  })
})

describe('numbers derived from the records', () => {
  it('computes the slippage floor and the quoted rate on bigints', () => {
    expect(minOutFloor(1_250_000n, 50)).toBe(1_243_750n)
    expect(quotedRate(500_000_000n, 1_250_000n)).toBe('0.250000')
    expect(quotedRate(0n, 1n)).toBeNull()
  })

  it('flags a swap that departs from its decision', () => {
    const checks = swapChecks(approved(), swap({ hbarIn: '400000000', minOut: '1000000' }))
    expect(checks.map((c) => c.kind)).toEqual(['amount-differs', 'min-out-below-floor'])
  })

  it('reads what the ledger moved for the donor, fee excluded', () => {
    const txId = '0.0.11700642-1796375104-992618021'
    const ledger = ledgerSwap(
      [
        {
          transaction_id: txId,
          consensus_timestamp: '1796375110.000000001',
          result: 'SUCCESS',
          nonce: 0,
          charged_tx_fee: 1_000_000,
          transfers: [
            { account: DONOR_ACCOUNT, amount: -501_000_000 },
            { account: '0.0.1234', amount: 500_000_000 },
          ],
          token_transfers: [],
        },
        {
          transaction_id: txId,
          consensus_timestamp: '1796375110.000000002',
          result: 'SUCCESS',
          nonce: 1,
          token_transfers: [
            { token_id: USDC, account: DONOR_ACCOUNT, amount: '1249000' },
            { token_id: USDC, account: '0.0.1234', amount: '-1249000' },
          ],
        },
      ],
      DONOR_ACCOUNT,
      USDC,
    )
    expect(ledger).toEqual({
      result: 'SUCCESS',
      consensusTimestamp: '1796375110.000000001',
      usdcIn: 1_249_000n,
      hbarOut: 500_000_000n,
    })
    expect(ledgerSwap([], DONOR_ACCOUNT, USDC)).toBeNull()
  })
})
