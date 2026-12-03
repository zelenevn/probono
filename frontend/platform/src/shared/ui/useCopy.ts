import { useCallback, useEffect, useRef, useState } from 'react'

export type CopyState = 'idle' | 'copied' | 'failed'

/**
 * Copies text to the clipboard and reports the result. The state returns to `idle` after
 * `resetAfterMs` (pass null to keep it until `reset`). A new copy restarts the timer, and the
 * timer is cleared on unmount.
 */
export function useCopy({ resetAfterMs = 2000 }: { resetAfterMs?: number | null } = {}) {
  const [state, setState] = useState<CopyState>('idle')
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const clear = useCallback(() => {
    clearTimeout(timer.current)
    timer.current = undefined
  }, [])

  useEffect(() => clear, [clear])

  const reset = useCallback(() => {
    clear()
    setState('idle')
  }, [clear])

  const copy = useCallback(
    async (text: string) => {
      clear()
      let next: CopyState
      try {
        await navigator.clipboard.writeText(text)
        next = 'copied'
      } catch {
        // Clipboard access can be blocked by the browser or permissions policy.
        next = 'failed'
      }
      clear()
      setState(next)
      if (resetAfterMs !== null) timer.current = setTimeout(() => setState('idle'), resetAfterMs)
      return next
    },
    [clear, resetAfterMs],
  )

  return { state, copy, reset }
}
