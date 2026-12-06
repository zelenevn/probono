import { formatHbar, formatUsdc } from '@probono/tools'

export type Asset = 'usdc' | 'hbar'

export type SessionRefusal =
  | 'session_spend_ceiling'
  | 'session_hbar_ceiling'
  | 'session_call_ceiling'

export type Ticket = { asset: Asset; hold: bigint }

export type Taken =
  | { ok: true; ticket: Ticket }
  | { ok: false; reason: SessionRefusal; detail: string }

export type SessionSnapshot = {
  maxUsdc: string
  spentUsdc: string
  heldUsdc: string
  roomUsdc: string
  maxHbar: string
  swappedHbar: string
  heldHbar: string
  roomHbar: string
  maxCalls: number
  calls: number
  callsLeft: number
}

const ceilingOf: Record<Asset, SessionRefusal> = {
  usdc: 'session_spend_ceiling',
  hbar: 'session_hbar_ceiling',
}

const units: Record<Asset, { format: (amount: bigint) => string; name: string }> = {
  usdc: { format: formatUsdc, name: 'USDC' },
  hbar: { format: formatHbar, name: 'HBAR' },
}

export class SessionCeilingError extends Error {
  override name = 'SessionCeilingError'
  readonly reason: SessionRefusal

  constructor(message: string, reason: SessionRefusal = 'session_spend_ceiling') {
    super(message)
    this.reason = reason
  }
}

type Tally = { max: bigint; spent: bigint; held: bigint }

export class SessionLimits {
  readonly maxUnits: bigint
  readonly maxTinybar: bigint
  readonly maxCalls: number
  #tally: Record<Asset, Tally>
  #calls = 0
  #logFailure: string | null = null
  #rejectedProposal: string | null = null

  constructor(maxUnits: bigint, maxCalls: number, maxTinybar: bigint) {
    this.maxUnits = maxUnits
    this.maxTinybar = maxTinybar
    this.maxCalls = maxCalls
    this.#tally = {
      usdc: { max: maxUnits, spent: 0n, held: 0n },
      hbar: { max: maxTinybar, spent: 0n, held: 0n },
    }
  }

  get spent(): bigint {
    return this.#tally.usdc.spent
  }

  get held(): bigint {
    return this.#tally.usdc.held
  }

  get swapped(): bigint {
    return this.#tally.hbar.spent
  }

  get heldTinybar(): bigint {
    return this.#tally.hbar.held
  }

  get calls(): number {
    return this.#calls
  }

  room(asset: Asset): bigint {
    const tally = this.#tally[asset]
    const left = tally.max - tally.spent - tally.held
    return left > 0n ? left : 0n
  }

  #ceilingDetail(asset: Asset, asked: bigint | undefined): string {
    const { format, name } = units[asset]
    const prefix = asked === undefined ? '' : `${format(asked)} ${name} asked, `
    return `${prefix}${format(this.room(asset))} ${name} left of the session ceiling of ${format(this.#tally[asset].max)} ${name}`
  }

  begin(cap: bigint | undefined, asset: Asset): Taken {
    if (this.#calls >= this.maxCalls) {
      return {
        ok: false,
        reason: 'session_call_ceiling',
        detail: `this session allows ${this.maxCalls} money-moving calls and has made ${this.#calls}`,
      }
    }
    const room = this.room(asset)
    if (room <= 0n || (cap !== undefined && cap > room)) {
      return { ok: false, reason: ceilingOf[asset], detail: this.#ceilingDetail(asset, cap) }
    }
    const ticket = { asset, hold: cap ?? 0n }
    this.#calls += 1
    this.#tally[asset].held += ticket.hold
    return { ok: true, ticket }
  }

  beginCall(): { ok: true } | { ok: false; reason: SessionRefusal; detail: string } {
    if (this.#calls >= this.maxCalls) {
      return {
        ok: false,
        reason: 'session_call_ceiling',
        detail: `this session allows ${this.maxCalls} counted calls and has made ${this.#calls}`,
      }
    }
    this.#calls += 1
    return { ok: true }
  }

  cancelCall(): void {
    this.#calls -= 1
  }

  reserve(ticket: Ticket, amount: bigint): void {
    if (amount <= ticket.hold) return
    const extra = amount - ticket.hold
    if (extra > this.room(ticket.asset)) {
      throw new SessionCeilingError(
        this.#ceilingDetail(ticket.asset, amount),
        ceilingOf[ticket.asset],
      )
    }
    ticket.hold += extra
    this.#tally[ticket.asset].held += extra
  }

  settle(ticket: Ticket, moved: bigint): void {
    const tally = this.#tally[ticket.asset]
    tally.held -= ticket.hold
    tally.spent += moved
    ticket.hold = 0n
  }

  cancel(ticket: Ticket): void {
    this.#tally[ticket.asset].held -= ticket.hold
    this.#calls -= 1
    ticket.hold = 0n
  }

  noteRejectedProposal(decisionId: string): void {
    this.#rejectedProposal ??= decisionId
  }

  rejectedProposal(): string | null {
    return this.#rejectedProposal
  }

  breakLog(reason: string): void {
    this.#logFailure = reason
  }

  logFailure(): string | null {
    return this.#logFailure
  }

  snapshot(): SessionSnapshot {
    const { usdc, hbar } = this.#tally
    return {
      maxUsdc: formatUsdc(usdc.max),
      spentUsdc: formatUsdc(usdc.spent),
      heldUsdc: formatUsdc(usdc.held),
      roomUsdc: formatUsdc(this.room('usdc')),
      maxHbar: formatHbar(hbar.max),
      swappedHbar: formatHbar(hbar.spent),
      heldHbar: formatHbar(hbar.held),
      roomHbar: formatHbar(this.room('hbar')),
      maxCalls: this.maxCalls,
      calls: this.#calls,
      callsLeft: Math.max(this.maxCalls - this.#calls, 0),
    }
  }
}
