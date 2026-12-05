// The provider posts a call's receipt a few seconds after the answer, so right after a call the
// runner reports it `pending`. The runner checks again on every history read, so the history is
// read again shortly after the call, and once more if the receipt is still not in.

/** First re-read of the history after a call. */
export const FIRST_REREAD_MS = 10_000
/** Second re-read, counted from the call, while its receipt is still pending or missing. */
export const SECOND_REREAD_MS = 30_000

const awaiting = new Set(['pending', 'missing'])

type Entry = { callId: string; receipt: string }

/** Schedules the re-reads after the call `callId`; returns a function that cancels them. */
export function rereadReceipts(
  callId: string,
  refetch: () => Promise<Entry[] | undefined>,
): () => void {
  let cancelled = false
  let timer: ReturnType<typeof setTimeout> | undefined
  timer = setTimeout(async () => {
    const calls = await refetch().catch(() => undefined)
    if (cancelled) return
    const made = calls?.find((c) => c.callId === callId)
    if (made && !awaiting.has(made.receipt)) return
    timer = setTimeout(
      () => void refetch().catch(() => undefined),
      SECOND_REREAD_MS - FIRST_REREAD_MS,
    )
  }, FIRST_REREAD_MS)
  return () => {
    cancelled = true
    clearTimeout(timer)
  }
}
