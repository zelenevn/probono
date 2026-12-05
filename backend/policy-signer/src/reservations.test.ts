import { describe, expect, it } from 'vitest'
import { FEE_PAYER } from '../test/support/payments.ts'
import type { Debit, GrantLedger, GrantTerms } from './grant-state.ts'
import { lapseOf, type Reservation, ReservationStore, spendable } from './reservations.ts'

const GRANT_ID = 'grant-res-0001'

function terms(budget: bigint): GrantTerms {
  return { budget } as GrantTerms
}

function payment(transactionId: string, amount: bigint): Debit {
  return {
    transactionId,
    consensusTimestamp: '1.000000000',
    amount,
    payer: FEE_PAYER,
    credited: [],
  }
}

function ledger(budget: bigint | null, payments: Debit[] = []): GrantLedger {
  return {
    terms: budget === null ? null : terms(budget),
    payments,
    spent: payments.reduce((total, debit) => total + debit.amount, 0n),
  } as GrantLedger
}

function reservation(transactionId: string, amount: bigint, lapsesAt = 1_000): Reservation {
  return { grantId: GRANT_ID, transactionId, amount, lapsesAt }
}

const txA = `${FEE_PAYER}-800-000000001`
const txB = `${FEE_PAYER}-801-000000002`

describe('lapseOf', () => {
  it('lapses 135 seconds after the valid start, rounded up to the next whole second', () => {
    expect(lapseOf(`${FEE_PAYER}-1796375473-285836711`)).toBe(1_796_375_473 + 135 + 1)
  })

  it('lapses exactly 135 seconds after a valid start on a whole second', () => {
    expect(lapseOf(`${FEE_PAYER}-1796375473-000000000`)).toBe(1_796_375_473 + 135)
  })

  it('refuses a transaction ID that is not in Mirror Node form', () => {
    expect(() => lapseOf('0.0.7162784@1796375473.285836711')).toThrow(RangeError)
  })
})

describe('spendable', () => {
  it('is the budget less spent and reserved', () => {
    const result = spendable(
      ledger(20_000n, [payment(txA, 5_000n)]),
      [reservation(txB, 4_000n)],
      900,
    )
    expect(result).toEqual({
      budget: 20_000n,
      spent: 5_000n,
      reserved: 4_000n,
      spendable: 11_000n,
      open: [reservation(txB, 4_000n)],
    })
  })

  it('stops counting a reservation as reserved once the ledger shows its payment', () => {
    const result = spendable(
      ledger(20_000n, [payment(txA, 5_000n)]),
      [reservation(txA, 5_000n)],
      900,
    )
    expect(result).toMatchObject({ spent: 5_000n, reserved: 0n, spendable: 15_000n, open: [] })
  })

  it('counts a reservation until the second it lapses and frees it after', () => {
    const held = [reservation(txA, 5_000n, 1_000)]
    expect(spendable(ledger(20_000n), held, 1_000)).toMatchObject({ reserved: 5_000n })
    expect(spendable(ledger(20_000n), held, 1_001)).toMatchObject({
      reserved: 0n,
      spendable: 20_000n,
      open: [],
    })
  })

  it('has nothing to spend on a grant with no terms', () => {
    expect(spendable(ledger(null), [], 900)).toMatchObject({ budget: 0n, spendable: 0n })
  })

  it('never goes below zero', () => {
    const result = spendable(ledger(10_000n, [payment(txA, 12_000n)]), [], 900)
    expect(result.spendable).toBe(0n)
  })
})

describe('ReservationStore', () => {
  it('holds reservations per grant', () => {
    const store = new ReservationStore()
    store.add(reservation(txA, 1n))
    store.add({ ...reservation(txB, 2n), grantId: 'grant-res-0002' })
    expect(store.forGrant(GRANT_ID)).toEqual([reservation(txA, 1n)])
    expect(store.all()).toHaveLength(2)
  })

  it('releases one reservation by grant and transaction ID', () => {
    const store = new ReservationStore()
    store.add(reservation(txA, 1n))
    store.add(reservation(txB, 2n))
    store.release(GRANT_ID, txA)
    expect(store.forGrant(GRANT_ID)).toEqual([reservation(txB, 2n)])
  })

  it('keeps only the reservations still open', () => {
    const store = new ReservationStore()
    store.add(reservation(txA, 1n))
    store.add(reservation(txB, 2n))
    store.keepOpen(GRANT_ID, [reservation(txB, 2n)])
    expect(store.forGrant(GRANT_ID)).toEqual([reservation(txB, 2n)])
  })

  it('refuses the same transaction ID twice', () => {
    const store = new ReservationStore()
    store.add(reservation(txA, 1n))
    expect(() => store.add(reservation(txA, 1n))).toThrow(/already reserved/)
  })

  it('starts from restored reservations', () => {
    const store = new ReservationStore([reservation(txA, 1n)])
    expect(store.all()).toEqual([reservation(txA, 1n)])
  })
})
