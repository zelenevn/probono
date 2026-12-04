import { formatUsdc } from '@probono/tools'

export type Taken =
  | { ok: true; hold: bigint }
  | { ok: false; reason: SessionRefusal; detail: string }

export type SessionRefusal = 'session_spend_ceiling' | 'session_call_ceiling'

export type SessionSnapshot = {
  maxUsdc: string
  spentUsdc: string
  heldUsdc: string
  roomUsdc: string
  maxCalls: number
  calls: number
  callsLeft: number
}

export class SessionLimits {
  readonly maxUnits: bigint
  readonly maxCalls: number
  spent = 0n
  held = 0n
  calls = 0

  constructor(maxUnits: bigint, maxCalls: number) {
    this.maxUnits = maxUnits
    this.maxCalls = maxCalls
  }

  room(): bigint {
    const left = this.maxUnits - this.spent - this.held
    return left > 0n ? left : 0n
  }

  take(cap: bigint | undefined): Taken {
    if (this.calls >= this.maxCalls) {
      return {
        ok: false,
        reason: 'session_call_ceiling',
        detail: `this session allows ${this.maxCalls} money-moving calls and has made ${this.calls}`,
      }
    }
    const room = this.room()
    if (room <= 0n || (cap !== undefined && cap > room)) {
      const asked = cap === undefined ? '' : `${formatUsdc(cap)} USDC asked, `
      return {
        ok: false,
        reason: 'session_spend_ceiling',
        detail: `${asked}${formatUsdc(room)} USDC left of the session ceiling of ${formatUsdc(this.maxUnits)} USDC`,
      }
    }
    const hold = cap ?? room
    this.calls += 1
    this.held += hold
    return { ok: true, hold }
  }

  settle(hold: bigint, spent: bigint): void {
    this.held -= hold
    this.spent += spent
  }

  snapshot(): SessionSnapshot {
    return {
      maxUsdc: formatUsdc(this.maxUnits),
      spentUsdc: formatUsdc(this.spent),
      heldUsdc: formatUsdc(this.held),
      roomUsdc: formatUsdc(this.room()),
      maxCalls: this.maxCalls,
      calls: this.calls,
      callsLeft: Math.max(this.maxCalls - this.calls, 0),
    }
  }
}
