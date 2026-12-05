import type { GrantLedger } from './grant-state.ts'

export const SETTLEMENT_WINDOW_SECONDS = 120
export const MIRROR_CATCH_UP_SECONDS = 15
export const LAPSE_SECONDS = SETTLEMENT_WINDOW_SECONDS + MIRROR_CATCH_UP_SECONDS
export const LAPSE_SECONDS_ROUNDED_UP = LAPSE_SECONDS + 1

export type Reservation = {
  grantId: string
  transactionId: string
  amount: bigint
  lapsesAt: number
}

export type Spendable = {
  budget: bigint
  spent: bigint
  reserved: bigint
  spendable: bigint
  open: Reservation[]
}

const mirrorTransactionId = /^0\.0\.[1-9][0-9]*-([0-9]{1,19})-([0-9]{9})$/

export function lapseOf(transactionId: string): number {
  const match = mirrorTransactionId.exec(transactionId)
  if (!match) throw new RangeError(`not a Mirror Node transaction ID: ${transactionId}`)
  const [, seconds = '0', nanos = '0'] = match
  const partialSecond = Number(nanos) > 0 ? 1 : 0
  return Number(seconds) + LAPSE_SECONDS + partialSecond
}

function isOpen(reservation: Reservation, settled: Set<string>, now: number): boolean {
  return !settled.has(reservation.transactionId) && now <= reservation.lapsesAt
}

export function spendable(
  ledger: Pick<GrantLedger, 'terms' | 'spent' | 'payments'>,
  reservations: readonly Reservation[],
  now: number,
): Spendable {
  const settled = new Set(ledger.payments.map((payment) => payment.transactionId))
  const open = reservations.filter((reservation) => isOpen(reservation, settled, now))
  const reserved = open.reduce((total, reservation) => total + reservation.amount, 0n)
  const budget = ledger.terms?.budget ?? 0n
  const room = budget - ledger.spent - reserved
  return { budget, spent: ledger.spent, reserved, spendable: room > 0n ? room : 0n, open }
}

export class ReservationStore {
  #byGrant = new Map<string, Reservation[]>()

  constructor(restored: readonly Reservation[] = []) {
    for (const reservation of restored) this.add(reservation)
  }

  forGrant(grantId: string): Reservation[] {
    return [...(this.#byGrant.get(grantId) ?? [])]
  }

  all(): Reservation[] {
    return [...this.#byGrant.values()].flat()
  }

  add(reservation: Reservation): void {
    if (this.all().some((held) => held.transactionId === reservation.transactionId)) {
      throw new Error(`transaction ${reservation.transactionId} is already reserved`)
    }
    this.#byGrant.set(reservation.grantId, [...this.forGrant(reservation.grantId), reservation])
  }

  release(grantId: string, transactionId: string): void {
    this.#replace(
      grantId,
      this.forGrant(grantId).filter((held) => held.transactionId !== transactionId),
    )
  }

  keepOpen(grantId: string, open: readonly Reservation[]): void {
    const stillOpen = new Set(open.map((reservation) => reservation.transactionId))
    this.#replace(
      grantId,
      this.forGrant(grantId).filter((held) => stillOpen.has(held.transactionId)),
    )
  }

  #replace(grantId: string, reservations: Reservation[]): void {
    if (reservations.length === 0) this.#byGrant.delete(grantId)
    else this.#byGrant.set(grantId, reservations)
  }
}
