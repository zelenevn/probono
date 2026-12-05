export type Sleep = (ms: number) => Promise<void>

export type Clock = { now(): number; sleep: Sleep }

export const sleep: Sleep = (ms) => new Promise((done) => setTimeout(done, ms))

export const systemClock: Clock = { now: () => Date.now(), sleep }

export function clockOf(options: { now?: () => number; sleep?: Sleep }): Clock {
  return { now: options.now ?? systemClock.now, sleep: options.sleep ?? sleep }
}
