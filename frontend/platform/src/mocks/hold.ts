// Sample data only (VITE_MOCKS=1). The sample wallet and web runner answer at once, so a wait is
// never on screen. A test can hold one open, the way a person reading the request in HashPack or
// a slow model would, look at the page while it waits, then let it answer:
//
//   window.__probonoHold = { wallet: true }            before the click
//   window.__probonoHold = undefined                    when done looking,
//   window.dispatchEvent(new Event('probono:release'))  then let the held calls finish

export type Holdable = 'wallet' | 'runner'

declare global {
  interface Window {
    __probonoHold?: Partial<Record<Holdable, boolean>>
  }
}

/** Resolves at once, unless a test holds `what`: then on the next `probono:release` event. */
export function sampleHold(what: Holdable): Promise<void> {
  if (typeof window === 'undefined' || !window.__probonoHold?.[what]) return Promise.resolve()
  return new Promise((resolve) =>
    window.addEventListener('probono:release', () => resolve(), { once: true }),
  )
}
