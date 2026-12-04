import { formatUsdc } from '@probono/tools'

export type SessionRefusal = 'session_spend_ceiling' | 'session_call_ceiling'

export type Ticket = { hold: bigint }

export type Taken =
  | { ok: true; ticket: Ticket }
  | { ok: false; reason: SessionRefusal; detail: string }

export type SessionSnapshot = {
  maxUsdc: string
  spentUsdc: string
  heldUsdc: string
  roomUsdc: string
  maxCalls: number
  calls: number
  callsLeft: number
}

export class SessionCeilingError extends Error {
  override name = 'SessionCeilingError'
}

export class SessionLimits {
  readonly maxUnits: bigint
  readonly maxCalls: number
  #spent = 0n
  #held = 0n
  #calls = 0
  #logFailure: string | null = null

  constructor(maxUnits: bigint, maxCalls: number) {
    this.maxUnits = maxUnits
    this.maxCalls = maxCalls
  }

  get spent(): bigint {
    return this.#spent
  }

  get held(): bigint {
    return this.#held
  }

  get calls(): number {
    return this.#calls
  }

  room(): bigint {
    const left = this.maxUnits - this.#spent - this.#held
    return left > 0n ? left : 0n
  }

  #ceilingDetail(asked: bigint | undefined): string {
    const prefix = asked === undefined ? '' : `${formatUsdc(asked)} USDC asked, `
    return `${prefix}${formatUsdc(this.room())} USDC left of the session ceiling of ${formatUsdc(this.maxUnits)} USDC`
  }

  begin(cap: bigint | undefined): Taken {
    if (this.#calls >= this.maxCalls) {
      return {
        ok: false,
        reason: 'session_call_ceiling',
        detail: `this session allows ${this.maxCalls} money-moving calls and has made ${this.#calls}`,
      }
    }
    if (this.room() <= 0n || (cap !== undefined && cap > this.room())) {
      return { ok: false, reason: 'session_spend_ceiling', detail: this.#ceilingDetail(cap) }
    }
    const ticket = { hold: cap ?? 0n }
    this.#calls += 1
    this.#held += ticket.hold
    return { ok: true, ticket }
  }

  reserve(ticket: Ticket, amount: bigint): void {
    if (amount <= ticket.hold) return
    const extra = amount - ticket.hold
    if (extra > this.room()) throw new SessionCeilingError(this.#ceilingDetail(amount))
    ticket.hold += extra
    this.#held += extra
  }

  settle(ticket: Ticket, moved: bigint): void {
    this.#held -= ticket.hold
    this.#spent += moved
    ticket.hold = 0n
  }

  cancel(ticket: Ticket): void {
    this.#held -= ticket.hold
    this.#calls -= 1
    ticket.hold = 0n
  }

  breakLog(reason: string): void {
    this.#logFailure = reason
  }

  logFailure(): string | null {
    return this.#logFailure
  }

  snapshot(): SessionSnapshot {
    return {
      maxUsdc: formatUsdc(this.maxUnits),
      spentUsdc: formatUsdc(this.#spent),
      heldUsdc: formatUsdc(this.#held),
      roomUsdc: formatUsdc(this.room()),
      maxCalls: this.maxCalls,
      calls: this.#calls,
      callsLeft: Math.max(this.maxCalls - this.#calls, 0),
    }
  }
}
