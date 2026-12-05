import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FIRST_REREAD_MS, rereadReceipts, SECOND_REREAD_MS } from './receipts'

const entry = (callId: string, receipt: string) => ({ callId, receipt })

describe('rereadReceipts', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('re-reads the history about 10 s after a call and stops once its receipt is in', async () => {
    const refetch = vi.fn(async () => [entry('call-1', 'matched')])
    rereadReceipts('call-1', refetch)
    await vi.advanceTimersByTimeAsync(FIRST_REREAD_MS - 1)
    expect(refetch).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(refetch).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(SECOND_REREAD_MS)
    expect(refetch).toHaveBeenCalledTimes(1)
  })

  it('re-reads once more at about 30 s while the call is still pending or missing', async () => {
    for (const receipt of ['pending', 'missing']) {
      const refetch = vi.fn(async () => [entry('call-0', 'matched'), entry('call-1', receipt)])
      rereadReceipts('call-1', refetch)
      await vi.advanceTimersByTimeAsync(FIRST_REREAD_MS)
      expect(refetch).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(SECOND_REREAD_MS - FIRST_REREAD_MS)
      expect(refetch).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(refetch).toHaveBeenCalledTimes(2)
    }
  })

  it('reads nothing after it is cancelled', async () => {
    const refetch = vi.fn(async () => [entry('call-1', 'pending')])
    const cancel = rereadReceipts('call-1', refetch)
    await vi.advanceTimersByTimeAsync(FIRST_REREAD_MS)
    cancel()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(refetch).toHaveBeenCalledTimes(1)
  })
})
